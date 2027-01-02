import type { Command } from "@mu-agent/core";
import { normalizeUrl } from "./actions/navigate.ts";
import type { CommitLedger } from "./agent/state.ts";
import { formatLedger } from "./agent/state.ts";
import type { BrowserManager } from "./browser/manager.ts";
import { cdpOrigin } from "./cdp/connection.ts";
import { formatTabs } from "./tools/tabs.ts";

export function formatStatus(browser: BrowserManager, ledger: CommitLedger): string {
  const status = browser.status();
  const lines = [
    `browser: ${status.product ?? "not started yet"}${status.version ? ` ${status.version}` : ""}${status.headless ? " (headless)" : ""}`,
    `connection: ${status.mode === "cdp" ? `cdp ${status.endpoint ? cdpOrigin(status.endpoint) : ""}` : `managed profile "${status.profile}"`}`,
    ...(status.userDataDir ? [`profile dir: ${status.userDataDir}`] : []),
    `state: ${status.connected ? `connected${status.launched ? " (launched by mu)" : " (re-attached)"}` : "not connected (starts on the first browser action)"}`,
    ...(status.activeTab
      ? [
          `active tab: ${status.activeTab.tabId} ${JSON.stringify(status.activeTab.title)} ${status.activeTab.url}`,
        ]
      : []),
    `tabs: ${status.tabs}`,
    `background tabs: ${status.background ? "on" : "off"} (/background to change)`,
    `parallel sub-tasks: ${status.runningLanes} running${status.maxLanes === undefined ? " (no lane limit)" : `, up to ${status.maxLanes} at once`}`,
    "",
    "consequential actions this session:",
    formatLedger(ledger.records()),
  ];
  return lines.join("\n");
}

export function browserCommands(
  browser: BrowserManager,
  ledger: CommitLedger,
  saveBackground: (background: boolean) => Promise<void>,
): Command[] {
  return [
    {
      name: "background",
      description:
        "Work in background tabs, or show the work with a window per sub-task: /background [on|off]",
      run: async (ctx) => {
        const wanted = ctx.args.trim().toLowerCase();
        if (wanted && wanted !== "on" && wanted !== "off")
          return { handled: true, message: "Use /background on or /background off." };
        const background = wanted ? wanted === "on" : !browser.background;
        browser.setBackground(background);
        const lines = [
          background
            ? "Background tabs on: the agent and its sub-tasks work in tabs Chrome does not show, without taking focus."
            : "Background tabs off: Chrome shows the tab the agent works in, and each sub-task opens its own window.",
          "Sub-tasks already running are not affected.",
        ];
        const { headless, hidden } = browser.status();
        if (headless || hidden)
          lines.push(
            `The browser is running ${headless ? "headless" : "on a hidden screen"}, so there is no window to see either way.`,
          );
        try {
          await saveBackground(background);
        } catch (error) {
          lines.push(
            `Not saved, so it lasts for this session only: ${error instanceof Error ? error.message : error}`,
          );
        }
        return { handled: true, message: lines.join(" ") };
      },
    },
    {
      name: "browser",
      description: "Show browser status, the active tab, and consequential actions taken",
      run: () => ({ handled: true, message: formatStatus(browser, ledger) }),
    },
    {
      name: "tabs",
      description: "List the browser's open tabs",
      run: async () => {
        await browser.ensureConnected();
        return { handled: true, message: formatTabs(browser.tabs()) };
      },
    },
    {
      // Not "login": the terminal app's /login (provider accounts) would replace it.
      name: "signin",
      description: "Open a site in the browser window so you can sign in yourself: /signin [url]",
      run: async (ctx) => {
        const target = ctx.args.trim();
        let tab = await browser.activeTab();
        if (target) {
          let url: string;
          try {
            url = normalizeUrl(target);
          } catch (error) {
            return {
              handled: true,
              message: error instanceof Error ? error.message : String(error),
            };
          }
          tab = await browser.openTab(url);
        }
        await browser.connection
          ?.send("Target.activateTarget", { targetId: tab.targetId }, { timeoutMs: 3_000 })
          .catch(() => {});
        const { headless, hidden } = browser.status();
        return {
          handled: true,
          message:
            headless || hidden
              ? `The browser is running ${headless ? "headless" : "on a hidden screen"}, so there is no window to sign in with. Restart ${headless ? "without --headless" : "with browser.hidden off"} (or run \`mu browser login\`) to sign in.`
              : `Switched the browser window to ${tab.tabId}${target ? ` (${target})` : ""}. Sign in there, then tell me to continue.`,
        };
      },
    },
  ];
}
