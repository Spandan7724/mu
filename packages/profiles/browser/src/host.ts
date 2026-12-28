import type { ActionContext } from "./actions/click.ts";
import { uploadFiles } from "./actions/files.ts";
import { type FormField, fillForm } from "./actions/input.ts";
import { Stopwatch } from "./actions/types.ts";
import type { BrowserManager } from "./browser/manager.ts";
import type { PageModel, PageNode } from "./page/model.ts";
import { markPrivate } from "./page/private.ts";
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

// The whole page with each field's help, limits and choices. `reveal` shows privately
// filled answers: for the host's own checks, never for a model.
export async function capture(
  host: HostContext,
  options: { reveal?: boolean; maxOptions?: number } = {},
): Promise<PageModel> {
  const { tab, signal } = await actionContext(host);
  return capturePage(tab, {
    scope: "full",
    signal,
    details: true,
    maxText: 20_000,
    maxOptions: options.maxOptions ?? 300,
    ...(options.reveal ? { reveal: true } : {}),
  });
}

export interface HostFill {
  ref: string;
  ok: boolean;
  // Why it did not take. Absent for private fields, whose errors could quote the answer.
  problem?: string;
}

function textsOf(node: PageNode, out: string[] = []): string[] {
  if (node.name) out.push(node.name);
  if (node.options) out.push(...node.options);
  for (const child of node.children) textsOf(child, out);
  return out;
}

// Fills each field on its own, so one failure never hides another. `private` answers are
// masked from every later observation of this tab; a field whose region cannot be marked
// first is left empty.
export async function hostFill(
  host: HostContext,
  fields: FormField[],
  options: { private?: boolean } = {},
): Promise<HostFill[]> {
  const ctx = await actionContext(host);
  const { tab, signal } = ctx;
  const results: HostFill[] = [];
  for (const field of fields) {
    if (!options.private) {
      try {
        const filled = await fillForm(ctx, [field]);
        const failed = filled.ok === false || filled.kind === "value-mismatch";
        results.push({
          ref: field.ref,
          ok: !failed,
          ...(failed ? { problem: filled.extra ?? filled.summary } : {}),
        });
      } catch (error) {
        if (signal.aborted) throw error;
        results.push({
          ref: field.ref,
          ok: false,
          problem: error instanceof Error ? error.message : String(error),
        });
      }
      continue;
    }
    const filled = await tab.privateFields.whileFilling(async () => {
      try {
        const page = await capturePage(tab, { scope: "full", signal, maxOptions: 300 });
        tab.privateFields.begin(page.documentId, textsOf(page.root));
        if (!(await markPrivate(tab, field.ref, signal))) return false;
        // Held before anything is typed, so a crash midway still masks it.
        for (const answer of privateTexts(field, tab.refs.meta(field.ref)?.name))
          tab.privateFields.add(answer);
        return (await fillForm(ctx, [field])).ok !== false;
      } catch (error) {
        if (signal.aborted) throw error;
        return false;
      }
    });
    results.push({ ref: field.ref, ok: filled });
  }
  return results;
}

// Ticking a box answers with the box's own label.
function privateTexts(field: FormField, label: string | undefined): string[] {
  if (typeof field.value === "boolean") return label ? [label] : ["selected"];
  return Array.isArray(field.value) ? field.value : [field.value];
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

// For the host's own records: it shows private answers and is never sent to a model.
export async function screenshot(host: HostContext): Promise<Uint8Array> {
  const { tab, signal } = await actionContext(host);
  const shot = await captureScreenshot(tab, { signal, fullPage: true });
  return new Uint8Array(Buffer.from(shot.data, "base64"));
}
