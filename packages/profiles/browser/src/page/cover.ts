import type { Tab } from "../browser/tabs.ts";
import type { SecretRegistry } from "./secrets.ts";

// Runs in mu's own world of a frame, where page scripts cannot see it. Marks every field
// and text that shows one of the values, also when the page groups its characters, and
// draws them as dots. Without values: puts everything back.
const COVER_SCRIPT = `function (values) {
  var done = globalThis.__muCovered || [];
  done.forEach(function (one) { one.el.style.setProperty("-webkit-text-security", one.was, one.prio); if (one.bare && !one.el.getAttribute("style")) one.el.removeAttribute("style"); });
  done = globalThis.__muCovered = [];
  if (!values.length) return;
  var flat = function (text) { return String(text || "").replace(/[\\s-]+/g, ""); };
  var wanted = values.map(flat).filter(function (value) { return value.length > 3; });
  var shows = function (text) { var have = flat(text); return wanted.some(function (value) { return have.includes(value); }); };
  var cover = function (el) {
    if (!el || !el.style || done.some(function (one) { return one.el === el; })) return;
    done.push({ el: el, bare: !el.hasAttribute("style"), was: el.style.getPropertyValue("-webkit-text-security"), prio: el.style.getPropertyPriority("-webkit-text-security") });
    el.style.setProperty("-webkit-text-security", "disc", "important");
  };
  var walk = function (root) {
    root.querySelectorAll("*").forEach(function (el) {
      if (el.shadowRoot) walk(el.shadowRoot);
      if (/^(SCRIPT|STYLE|HTML|HEAD|BODY)$/.test(el.tagName)) return;
      if (/^(INPUT|TEXTAREA)$/.test(el.tagName)) { if (shows(el.value)) cover(el); return; }
      // The smallest element holding the whole value, and what its pieces are drawn by.
      if (el.textContent.length < 2000 && shows(el.textContent)) {
        var inner = Array.prototype.some.call(el.children, function (child) { return shows(child.textContent); });
        if (!inner) { cover(el); el.querySelectorAll("*").forEach(cover); }
      }
    });
  };
  walk(document);
}`;

async function run(tab: Tab, values: string[], signal: AbortSignal | undefined): Promise<void> {
  await Promise.all(
    tab.frames.list().map(async (frame) => {
      if (frame.session.detached) return;
      try {
        const contextId = await tab.frames.isolatedWorld(frame.frameId, signal);
        const done = await frame.session.send(
          "Runtime.evaluate",
          { expression: `(${COVER_SCRIPT})(${JSON.stringify(values)})`, contextId },
          { signal, timeoutMs: 5_000 },
        );
        if (done.exceptionDetails) throw new Error("page could not be covered");
      } catch (error) {
        const still = tab.frames.get(frame.frameId);
        if (still && !still.session.detached) throw error;
      }
    }),
  );
}

// Takes the picture while no password, code or other registered value can be read on the
// page. If a frame cannot be covered there is no picture.
export async function whileCovered<T>(
  tab: Tab,
  secrets: SecretRegistry,
  signal: AbortSignal | undefined,
  take: () => Promise<T>,
): Promise<T> {
  if (!secrets.size) return take();
  try {
    await run(tab, secrets.list(), signal);
    return await take();
  } finally {
    await run(tab, [], undefined).catch(() => {});
  }
}
