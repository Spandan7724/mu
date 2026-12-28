import type { Tab } from "../browser/tabs.ts";
import type { PageNode } from "./model.ts";

const MASK = "••••";

// Fields the host filled itself, whose answers the model must not see. Their page region
// is marked in mu's isolated world, out of reach of page scripts; the answers are held
// in memory so an echo elsewhere on the page is masked too.
export class PrivateFields {
  private readonly answers = new Set<string>();
  // Text already on the document before the first private answer went in: showing it
  // again tells nothing about the answer.
  private known = new Set<string>();
  private document: string | undefined;
  private filling = 0;

  // Private answers were typed on this tab; they stay masked on every later page.
  get active(): boolean {
    return this.answers.size > 0;
  }

  // The current document holds a private field.
  on(documentId: string | undefined): boolean {
    return this.active && this.document !== undefined && this.document === documentId;
  }

  // The host's own fill reads the options it has to choose from.
  async whileFilling<T>(work: () => Promise<T>): Promise<T> {
    this.filling++;
    try {
      return await work();
    } finally {
      this.filling--;
    }
  }

  begin(documentId: string, texts: Iterable<string>): void {
    if (this.document !== documentId) {
      this.document = documentId;
      this.known = new Set();
      for (const text of texts) this.known.add(clean(text));
    }
  }

  add(answer: string): void {
    const text = clean(answer);
    if (text) this.answers.add(text);
  }

  // An answer the page repeats: alone, or at the end of a short line ("Gender: Female").
  scrub(text: string): string {
    if (!this.active) return text;
    const shown = clean(text);
    for (const answer of this.answers) {
      if (shown === answer) return MASK;
      if (shown.length <= answer.length + 200 && endsWithWord(shown, answer))
        return `${text.trimEnd().slice(0, -answer.length).trimEnd()} ${MASK}`;
    }
    return text;
  }

  // Hides what a node says about a private answer. `marked`: inside a private region.
  // `lost`: the page replaced a marked region, so its controls can no longer be told apart.
  mask(node: PageNode, documentId: string, marked: boolean, lost: boolean): void {
    if (!this.active || this.filling > 0) return;
    const known = this.document === documentId && this.known.has(clean(node.name));
    const checkable = node.states.checked !== undefined;
    if (marked || (lost && (checkable || node.states.pressed || node.states.selected))) {
      node.private = true;
      delete node.states.checked;
      delete node.states.pressed;
      delete node.states.selected;
      if (node.value !== undefined) node.value = MASK;
      if (node.name && !known) node.name = MASK;
      if (node.segments && !known) delete node.segments;
      return;
    }
    if (node.value !== undefined) node.value = this.scrub(node.value);
    // A later form offering the same choices is not an echo of the answer.
    if (known || CHOICES.has(node.role)) return;
    const name = this.scrub(node.name);
    if (name === node.name) return;
    node.name = name;
    delete node.segments;
  }
}

const CHOICES = new Set(["option", "radio", "checkbox", "switch", "label", "menuitemradio"]);

function clean(text: string): string {
  return text.replace(/\s+/g, " ").trim().toLowerCase();
}

function endsWithWord(text: string, answer: string): boolean {
  return text.endsWith(answer) && !/[\p{L}\p{N}]/u.test(text.at(-answer.length - 1) ?? "");
}

// Marks the question around a control: the smallest box holding the control, its
// same-named radios and its label, but no other question's field.
const MARK = `function () {
  var FIELD = "input:not([type=hidden]),select,textarea,[role=combobox],[role=textbox],[role=radio],[contenteditable=true]";
  var own = [this];
  if (this.matches("input[type=radio]") && this.name) {
    var root = this.form || this.getRootNode();
    own = Array.prototype.filter.call(root.querySelectorAll("input[type=radio]"), function (r) { return r.name === this.name; }, this);
  }
  var box = this;
  var holds = function (el) { return own.every(function (o) { return el.contains(o); }); };
  while (!holds(box) && box.parentElement) box = box.parentElement;
  var group = this.closest("[role=radiogroup],fieldset,[role=group]");
  if (group && this.matches("[role=radio],[role=checkbox],input[type=checkbox]")) box = group;
  for (var up = box.parentElement; up && up !== document.body && up.tagName !== "FORM"; up = up.parentElement) {
    var others = Array.prototype.some.call(up.querySelectorAll(FIELD), function (f) {
      return !box.contains(f) && own.indexOf(f) < 0;
    });
    if (others) break;
    box = up;
  }
  (globalThis.__muPrivate = globalThis.__muPrivate || []).push(box);
  return true;
}`;

// False when the region could not be marked; the caller must then not fill the field.
export async function markPrivate(tab: Tab, ref: string, signal?: AbortSignal): Promise<boolean> {
  const target = tab.refs.resolve(ref);
  const frame = target && tab.frames.get(target.frameId);
  if (!target || !frame || frame.session.detached) return false;
  const executionContextId = await tab.frames.isolatedWorld(target.frameId, signal);
  const { object } = await frame.session.send(
    "DOM.resolveNode",
    { backendNodeId: target.backendNodeId, executionContextId, objectGroup: "mu-action" },
    { signal, timeoutMs: 3_000 },
  );
  if (!object.objectId) return false;
  const marked = await frame.session.send(
    "Runtime.callFunctionOn",
    { objectId: object.objectId, functionDeclaration: MARK, returnByValue: true },
    { signal, timeoutMs: 3_000 },
  );
  return marked.result.value === true;
}
