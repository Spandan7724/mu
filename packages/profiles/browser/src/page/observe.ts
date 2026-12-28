import type { Stopwatch } from "../actions/types.ts";
import type { BrowserManager } from "../browser/manager.ts";
import type { JsDialog, Tab } from "../browser/tabs.ts";
import type { PageModel, PageNode } from "./model.ts";
import { fencePageContent, mergeSeen, renderSnapshot } from "./render.ts";
import { StaleRefError } from "./resolve.ts";
import { captureScreenshot, type Screenshot, screenshotHeader } from "./screenshot.ts";
import { type CaptureOptions, capturePage } from "./snapshot.ts";

export interface Observation {
  text: string;
  url: string;
  title: string;
  fingerprint: string;
  tokens: number;
  model?: PageModel;
  screenshot?: Screenshot;
}

export interface ObserveOptions {
  scope?: "viewport" | "full";
  budgetTokens?: number;
  // true: always; a function decides from what the capture showed, and the
  // screenshot is only taken when it says so.
  screenshot?: boolean | ((model: PageModel, rendered: string, fingerprint: string) => boolean);
  // Render only this node's subtree (full scope within it).
  subtreeRef?: string;
}

function findByRef(node: PageNode, ref: string): PageNode | undefined {
  if (node.ref === ref) return node;
  for (const child of node.children) {
    const found = findByRef(child, ref);
    if (found) return found;
  }
  return undefined;
}

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export function fingerprintOf(url: string, body: string): string {
  return `${url}#${Bun.hash(body).toString(36)}`;
}

// Only mu's own facts: whether a dialog is open, never its page-written message.
function describeDialog(dialog: JsDialog | undefined): string {
  if (!dialog) return "none";
  return `${dialog.type} open (its message is in the page content) — handle it with the dialog tool before anything else`;
}

interface HeaderFacts {
  url: string;
  scrollY?: number;
  pageHeight?: number;
  viewport?: { width: number; height: number };
  newDocument?: boolean;
}

// The header holds what mu itself knows; page-written text (title, dialog message)
// goes inside the untrusted fence through pageFacts.
export function renderHeader(
  facts: HeaderFacts,
  tabs: { count: number; active: string },
  dialog: JsDialog | undefined,
): string {
  const layout = [
    `tabs: ${tabs.count} (active: ${tabs.active})`,
    facts.scrollY !== undefined && facts.pageHeight !== undefined
      ? `scroll: ${facts.scrollY}/${facts.pageHeight} px`
      : "scroll: unknown",
    facts.viewport ? `viewport ${facts.viewport.width}x${facts.viewport.height}` : undefined,
  ].filter(Boolean);
  return [
    `[page] url: ${facts.url}${facts.newDocument ? " (new page: refs from earlier observations no longer apply)" : ""}`,
    layout.join(" · "),
    `dialog: ${describeDialog(dialog)}`,
  ].join("\n");
}

export function pageFacts(title: string, dialog?: JsDialog): string[] {
  return [
    `title: ${title || "(untitled)"}`,
    ...(dialog
      ? [
          `${dialog.type} dialog says: ${JSON.stringify(dialog.message.replace(/\s+/g, " ").slice(0, 300))}`,
        ]
      : []),
  ];
}

export async function observe(
  manager: BrowserManager,
  tab: Tab,
  stopwatch: Stopwatch,
  signal?: AbortSignal,
  options: ObserveOptions = {},
): Promise<Observation> {
  let shot =
    options.screenshot === true && !tab.dialog
      ? stopwatch.time("screenshotMs", () => captureScreenshot(tab, manager.secrets, { signal }))
      : undefined;
  // Keep a rejected screenshot from surfacing as an unhandled rejection before it is awaited.
  shot?.catch(() => {});
  const observation = await stopwatch.time("snapshotMs", async (): Promise<Observation> => {
    const tabs = { count: manager.tabs().length, active: tab.tabId };
    // A pending JS dialog blocks the renderer; only browser-side facts are available.
    if (tab.dialog) {
      const body = fencePageContent([
        ...pageFacts(tab.title, tab.dialog),
        "(the page is blocked until the dialog is handled)",
      ]);
      const text = `${renderHeader({ url: tab.url }, tabs, tab.dialog)}\n${body}`;
      return {
        text,
        url: tab.url,
        title: tab.title,
        fingerprint: fingerprintOf(tab.url, body),
        tokens: estimateTokens(text),
      };
    }
    const capture: CaptureOptions = {
      scope: options.subtreeRef ? "full" : (options.scope ?? "viewport"),
      signal,
    };
    let model = await capturePage(tab, capture);
    for (const secret of model.secrets) manager.secrets.add(secret);
    if (options.subtreeRef) {
      const subtree = findByRef(model.root, options.subtreeRef);
      if (!subtree) {
        throw new StaleRefError(options.subtreeRef, "is not on the page any more");
      }
      model = {
        ...model,
        root: { ...model.root, children: [subtree] },
        offscreen: { above: 0, below: 0 },
      };
      delete model.modal;
    }
    const previous =
      tab.previous && tab.previous.documentId === model.documentId ? tab.previous : undefined;
    const rendered = renderSnapshot(model, {
      scope: capture.scope,
      ...(options.budgetTokens !== undefined ? { budgetTokens: options.budgetTokens } : {}),
      previous,
      preamble: pageFacts(model.title),
    });
    tab.previous = { documentId: model.documentId, ...mergeSeen(previous, rendered) };
    tab.url = model.url;
    tab.title = model.title;
    const header = renderHeader(
      {
        url: model.url,
        scrollY: model.viewport.scrollY,
        pageHeight: model.viewport.pageHeight,
        viewport: { width: model.viewport.width, height: model.viewport.height },
        newDocument: model.newDocument,
      },
      tabs,
      tab.dialog,
    );
    const text = `${header}\n${rendered.text}`;
    const fingerprint = fingerprintOf(model.url, rendered.canonical);
    if (
      typeof options.screenshot === "function" &&
      options.screenshot(model, rendered.text, fingerprint)
    ) {
      shot = stopwatch.time("screenshotMs", () =>
        captureScreenshot(tab, manager.secrets, { signal }),
      );
      shot.catch(() => {});
    }
    return {
      text,
      url: model.url,
      title: model.title,
      fingerprint,
      tokens: estimateTokens(text),
      model,
    };
  });
  if (!shot) return observation;
  const screenshot = await shot.catch(() => undefined);
  if (!screenshot) return observation;
  const [first, ...rest] = observation.text.split("\n<page_content");
  return {
    ...observation,
    text: `${first}\n${screenshotHeader(screenshot)}\n<page_content${rest.join("\n<page_content")}`,
    screenshot,
  };
}
