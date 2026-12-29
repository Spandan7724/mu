import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { rmSync } from "node:fs";
import type { AnyTool, ToolResult } from "@mu-agent/core";
import { pageBlocker } from "./agent/handoff.ts";
import { userDone } from "./host.ts";
import {
  type BrowserProfile,
  browserProfile,
  capture,
  choices,
  closeLists,
  hostFill,
  type PageNode,
  screenshot,
} from "./index.ts";
import { describeWithBrowser, tempUserDataDir, testBrowserPath } from "./testing/chrome.ts";

setDefaultTimeout(30_000);

const FORM = `<!doctype html><title>Form</title><h1>Apply</h1>
<form onsubmit="return false">
<label>Full name <input id="name" required maxlength="40" aria-describedby="hint"></label><p id="hint">As on your passport</p>
<fieldset><legend>Gender</legend>
  <label><input type="radio" name="g" value="f">Female</label>
  <label><input type="radio" name="g" value="m">Male</label></fieldset>
<div><label for="dis">Disability status</label><select id="dis"><option>Select</option><option>Yes, I have one</option><option>No, I do not</option></select></div>
<div id="box"><span id="cl">Community</span><div role="combobox" tabindex="0" aria-labelledby="cl" aria-expanded="false" id="combo">Choose</div><ul role="listbox" id="list" hidden><li role="option">Alpha group</li><li role="option">Beta group</li></ul></div>
<label>City <input id="city"></label>
<input id="course" placeholder="B.Tech">
<label>Notes <input id="notes" oninput="fetch('/save',{method:'POST'})"></label>
<span role="progressbar" aria-label="Loading" style="display:block;width:34px;height:34px;opacity:0"></span>
<button type="button" onclick="this.textContent='Sent'">Send</button>
</form>
<script>
const combo=document.getElementById("combo"),list=document.getElementById("list");
combo.onclick=()=>{list.hidden=!list.hidden;combo.setAttribute("aria-expanded",String(!list.hidden))};
for(const o of list.children)o.onclick=()=>{combo.textContent=o.textContent;list.hidden=true;combo.setAttribute("aria-expanded","false")};
</script>`;

function nodes(node: PageNode): PageNode[] {
  return [node, ...node.children.flatMap(nodes)];
}

describeWithBrowser("a host fills fields in the agent's tab", () => {
  const home = tempUserDataDir();
  let server: ReturnType<typeof Bun.serve>;
  let profile: BrowserProfile;
  const run = async (name: string, args: Record<string, unknown>) => {
    const result = (await (profile.toolset.find((tool) => tool.name === name) as AnyTool).execute(
      "x",
      args,
      new AbortController().signal,
    )) as ToolResult;
    return {
      text: result.content.map((block) => (block.type === "text" ? block.text : "")).join(""),
      raw: JSON.stringify(result),
      image: result.content.some((block) => block.type === "image"),
    };
  };
  const find = async (role: string, name: string) =>
    nodes((await capture(profile)).root).find(
      (node) => node.role === role && node.name.startsWith(name),
    ) as PageNode;

  beforeAll(async () => {
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response(FORM, { headers: { "content-type": "text/html" } }),
    });
    profile = await browserProfile({
      home,
      headless: process.env.MU_TEST_HEADED !== "1",
      keepOpen: false,
      vision: "on",
      ...(testBrowserPath ? { executable: testBrowserPath } : {}),
    });
  });
  afterAll(async () => {
    await profile.browser.shutdown({ close: true });
    server.stop(true);
    rmSync(home, { recursive: true, force: true });
  });

  test("a full capture carries help, limits and choices, with the agent's refs", async () => {
    const page = await run("navigate", { url: server.url.href });
    const name = await find("textbox", "Full name");
    expect(page.text).toContain(`[ref=${name.ref}]`);
    expect(name.field).toMatchObject({ type: "text", maxLength: 40, help: "As on your passport" });
    expect((await find("combobox", "Disability")).options).toHaveLength(3);
    expect((await find("radio", "Female")).field?.group).toBe("g");
    const community = await find("combobox", "Community");
    expect(community.field?.shown).toContain("Choose");
    expect(await choices(profile, community.ref as string)).toEqual(["Alpha group", "Beta group"]);
    expect((await find("combobox", "Community")).states.expanded).toBe(false);
    const [ok, bad] = await hostFill(profile, [
      { ref: name.ref as string, value: "Ada Lovelace" },
      { ref: (await find("combobox", "Disability")).ref as string, value: "Maybe" },
    ]);
    expect(ok).toEqual({ ref: name.ref as string, ok: true });
    expect(bad?.problem).toContain("Yes, I have one");
    expect((await find("textbox", "Full name")).value).toBe("Ada Lovelace");
  });

  test("reading choices leaves buttons alone and reads a native select without choosing", async () => {
    const send = await find("button", "Send");
    expect(await choices(profile, send.ref as string)).toEqual([]);
    expect((await find("button", "Send")).ref).toBe(send.ref);
    const native = await find("combobox", "Disability");
    expect(await choices(profile, native.ref as string)).toEqual([
      "Select",
      "Yes, I have one",
      "No, I do not",
    ]);
    expect((await find("combobox", "Disability")).value).toBe(native.value);
  });

  test("the host fills radios and dropdowns and reads back what they hold", async () => {
    const filled = await hostFill(profile, [
      { ref: (await find("radio", "Female")).ref as string, value: true },
      { ref: (await find("combobox", "Disability")).ref as string, value: "No, I do not" },
      { ref: (await find("combobox", "Community")).ref as string, value: "Beta group" },
    ]);
    expect(filled.map((one) => one.ok)).toEqual([true, true, true]);
    expect((await find("radio", "Female")).states.checked).toBe("true");
    expect((await find("combobox", "Disability")).value).toBe("No, I do not");
    expect((await find("combobox", "Community")).field?.shown).toContain("Beta group");
    expect((await screenshot(profile)).length).toBeGreaterThan(1_000);
  });

  test("a dropdown left open is closed without choosing", async () => {
    await run("navigate", { url: server.url.href });
    await run("click", { ref: (await find("combobox", "Community")).ref });
    expect((await find("combobox", "Community")).states.expanded).toBe(true);
    await closeLists(profile);
    const combo = await find("combobox", "Community");
    expect(combo.states.expanded).toBe(false);
    expect(combo.field?.shown).toBe("Community Choose");
  });

  test("a captcha counts as done once passed, also in an embedded form, though it stays", async () => {
    const widget = (name: string) =>
      `<div class="g-recaptcha" style="width:304px;height:78px"><iframe title="reCAPTCHA" srcdoc="tick" width="304" height="78"></iframe><textarea name="${name}" style="display:none"></textarea></div>`;
    const badge = `<div class="grecaptcha-badge" style="width:256px;height:60px"><iframe title="reCAPTCHA" srcdoc="badge" width="256" height="60"></iframe><textarea name="g-recaptcha-response" style="display:none"></textarea></div>`;
    const waitOn = async (html: string, solve: string) => {
      await run("navigate", { url: server.url.href });
      await run("evaluate", { function: `document.body.innerHTML = ${JSON.stringify(html)}, 1` });
      await Bun.sleep(300);
      const tab = profile.browser.currentTab();
      if (!tab) throw new Error("no tab");
      let done = false;
      const waiting = userDone(
        tab,
        "complete the captcha",
        undefined,
        new AbortController().signal,
      );
      void waiting.then(() => {
        done = true;
      });
      await Bun.sleep(2_600);
      expect(done).toBe(false);
      await run("evaluate", { function: `${solve}, 1` });
      return waiting;
    };
    await run("navigate", { url: server.url.href });
    const pair = widget("g-recaptcha-response").repeat(2);
    await run("evaluate", { function: `document.body.innerHTML = ${JSON.stringify(pair)}, 1` });
    const blocker = await pageBlocker(await profile.browser.activeTab(), undefined);
    await run("evaluate", { function: 'document.querySelector("textarea").value = "first", 1' });
    expect(await blocker?.present()).toBe(true);
    await run("evaluate", {
      function: 'document.querySelectorAll("textarea")[1].value = "second", 1',
    });
    expect(await blocker?.present()).toBe(false);

    const plain = await waitOn(
      badge + widget("g-recaptcha-response"),
      `document.querySelector(".g-recaptcha textarea").value = "token"`,
    );
    expect(plain).toContain("is gone");
    const turnstile = await waitOn(
      `<div class="cf-turnstile" style="width:300px;height:65px"><input type="hidden" name="cf-turnstile-response"></div>`,
      `document.querySelector("[name=cf-turnstile-response]").value = "token"`,
    );
    expect(turnstile).toContain("is gone");
    const embedded = await waitOn(
      `<iframe id="form" width="600" height="400" srcdoc='${widget("h-captcha-response")}'></iframe>`,
      `document.getElementById("form").contentDocument.querySelector("textarea").value = "token"`,
    );
    expect(embedded).toContain("is gone");
    await run("navigate", { url: server.url.href });
  });

  test("a field that holds the same words as its example text is read as filled", async () => {
    const course = await find("textbox", "B.Tech");
    expect(course.value).toBeUndefined();
    await hostFill(profile, [{ ref: course.ref as string, value: "B.Tech" }]);
    expect((await find("textbox", "B.Tech")).value).toBe("B.Tech");
    expect((await run("snapshot", { scope: "full" })).text).toMatch(
      /textbox "B\.Tech" \[ref=\w+\][^\n]*: B\.Tech/,
    );
  });

  // Forms that save as you type often keep their spinner on the page, faded out.
  test("a spinner nobody can see doesn't hold up a field that saves itself", async () => {
    const started = performance.now();
    const [notes] = await hostFill(profile, [
      { ref: (await find("textbox", "Notes")).ref as string, value: "hello" },
    ]);
    expect(notes?.ok).toBe(true);
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});
