import { type AnyTool, errorResult, type ToolResult } from "@mu-agent/core";
import { hostOf } from "../actions/navigate.ts";
import type { BrowserManager } from "../browser/manager.ts";
import type { Tab } from "../browser/tabs.ts";
import { CdpError, isCdpError } from "../cdp/connection.ts";
import { siteOf } from "../page/network.ts";

// Statuses that mean the site turned the browser away, not that the page is missing.
const REFUSED = new Set([401, 403, 429, 503, 999]);

export function refusedStatus(tab: Tab | undefined): number | undefined {
  const status = tab?.documentStatus;
  return status !== undefined && REFUSED.has(status) ? status : undefined;
}

// Once per document: what the server answered, and how often this site refused
// the session, so returning to a site that turns the browser away stops looking new.
export function statusNote(
  browser: BrowserManager,
  tab: Tab,
  documentId: string | undefined,
): string | undefined {
  const status = tab.documentStatus;
  if (status === undefined || status < 400 || !documentId || tab.refusalNoted === documentId)
    return undefined;
  tab.refusalNoted = documentId;
  if (!REFUSED.has(status)) return `note: the server answered this page with HTTP ${status}`;
  const host = hostOf(tab.url);
  const count = browser.countRefusal(siteOf(tab.url) ?? host);
  return count === 1
    ? `note: ${host} answered with HTTP ${status}: it refused this browser (a block or check page, not the content). Reloading or coming back will not change that; use another source, or hand off if a person can pass the check.`
    : `note: ${host} has refused this browser ${count} times this session (HTTP ${status}). Do not return to it in this task; use another source, or hand off if a person can pass the check.`;
}

// Per-load noise (request ids, timings, tokens in URLs) that makes the same page
// read differently each time.
export function stableText(text: string): string {
  return text
    .replace(/(https?:\/\/[^\s"'<>?#)]*)[?#][^\s"'<>)]*/g, "$1")
    .replace(/\d+(\.\d+)?\s?(ms|s)\b/g, "#")
    .replace(/\b(?=[\w-]*\d)[\w-]{10,}\b/g, "#")
    .replace(/\d{3,}/g, "#");
}

function loopKey(result: ToolResult, tab: Tab | undefined): string {
  const status = refusedStatus(tab);
  if (tab && status !== undefined) return `refused ${siteOf(tab.url) ?? hostOf(tab.url)} ${status}`;
  const text = result.content.map((block) => (block.type === "text" ? block.text : "")).join("\n");
  return `${result.isError === true} ${Bun.hash(stableText(text)).toString(36)}`;
}

export function plainCdpError(error: unknown): string {
  if (!(error instanceof CdpError)) return error instanceof Error ? error.message : String(error);
  switch (error.kind) {
    case "timeout":
      return "the page did not respond in time (it may be busy loading or running scripts); wait a moment, then try again";
    case "target-closed":
      return "the tab closed or the browser disconnected; check the open tabs and try again";
    case "context-gone":
      return "the page navigated or reloaded while it was being read; look at it again";
    case "stale-node":
      return "the element is no longer on the page; take a fresh snapshot";
    default:
      return error.message.replace(/^[A-Z][A-Za-z]+\.[a-zA-Z]+: /, "");
  }
}

const READ_ONLY = new Set(["snapshot", "screenshot", "read_page", "find"]);
const RETRY_AFTER_MS = 500;

// Page tools hand the kernel a loop key that ignores per-load noise, and protocol
// failures reach the model as plain words. Reads repeat once by themselves.
export function pageOutcomes(tool: AnyTool, browser: BrowserManager): AnyTool {
  return {
    ...tool,
    execute: async (...args) => {
      const signal = args[2];
      let result: ToolResult;
      try {
        result = await tool.execute(...args);
      } catch (error) {
        if (signal.aborted || !isCdpError(error, "timeout", "context-gone")) {
          if (signal.aborted || !(error instanceof CdpError)) throw error;
          return errorResult(plainCdpError(error));
        }
        if (!READ_ONLY.has(tool.name)) return errorResult(plainCdpError(error));
        await Bun.sleep(RETRY_AFTER_MS);
        try {
          result = await tool.execute(...args);
        } catch (again) {
          if (signal.aborted || !(again instanceof CdpError)) throw again;
          return errorResult(plainCdpError(again));
        }
      }
      return { ...result, loopKey: loopKey(result, browser.currentTab()) };
    },
  };
}
