import type { ActionContext } from "./actions/click.ts";
import { uploadFiles } from "./actions/files.ts";
import { type FormField, fillForm, readChoices } from "./actions/input.ts";
import { Stopwatch } from "./actions/types.ts";
import type { BrowserManager } from "./browser/manager.ts";
import type { PageModel } from "./page/model.ts";
import { captureScreenshot } from "./page/screenshot.ts";
import { capturePage } from "./page/snapshot.ts";

// What an application embedding the browser agent does with the same tab the agent uses:
// read the page, fill fields by the refs the agent sees, and check what they hold. Call
// these from a tool of the agent (tools run one at a time), never while it acts.
export interface HostContext {
  browser: BrowserManager;
  signal?: AbortSignal | undefined;
}

async function actionContext({ browser, signal }: HostContext): Promise<ActionContext> {
  const actionSignal = browser.actionSignal(signal);
  return {
    browser,
    tab: await browser.activeTab(actionSignal),
    stopwatch: new Stopwatch(),
    signal: actionSignal,
  };
}

// The whole page with each field's help, limits and choices.
export async function capture(
  host: HostContext,
  options: { maxOptions?: number } = {},
): Promise<PageModel> {
  const { tab, signal } = await actionContext(host);
  return capturePage(tab, {
    scope: "full",
    signal,
    details: true,
    maxText: 200_000,
    maxOptions: options.maxOptions ?? 5000,
  });
}

// What a closed dropdown offers; empty when it lists nothing until something is typed.
export async function choices(host: HostContext, ref: string): Promise<string[]> {
  const ctx = await actionContext(host);
  return readChoices(ctx, ref).catch((error) => {
    if (ctx.signal.aborted) throw error;
    return [];
  });
}

export interface HostFill {
  ref: string;
  ok: boolean;
  // Why it did not take.
  problem?: string;
}

// Fills each field on its own, so one failure never hides another.
export async function hostFill(host: HostContext, fields: FormField[]): Promise<HostFill[]> {
  const ctx = await actionContext(host);
  const results: HostFill[] = [];
  for (const field of fields) {
    try {
      const filled = await fillForm(ctx, [field]);
      const failed = filled.ok === false || filled.kind === "value-mismatch";
      results.push({
        ref: field.ref,
        ok: !failed,
        ...(failed ? { problem: filled.extra ?? filled.summary } : {}),
      });
    } catch (error) {
      if (ctx.signal.aborted) throw error;
      results.push({
        ref: field.ref,
        ok: false,
        problem: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return results;
}

export async function uploadFile(
  host: HostContext,
  ref: string,
  path: string,
  root: string,
): Promise<HostFill> {
  const ctx = await actionContext(host);
  try {
    const result = await uploadFiles(ctx, ref, [path], [root]);
    return result.ok === false ? { ref, ok: false, problem: result.summary } : { ref, ok: true };
  } catch (error) {
    if (ctx.signal.aborted) throw error;
    return { ref, ok: false, problem: error instanceof Error ? error.message : String(error) };
  }
}

// The page as it stands, for the host's own records.
export async function screenshot(host: HostContext): Promise<Uint8Array> {
  const { tab, signal } = await actionContext(host);
  const shot = await captureScreenshot(tab, host.browser.secrets, { signal, fullPage: true });
  return new Uint8Array(Buffer.from(shot.data, "base64"));
}
