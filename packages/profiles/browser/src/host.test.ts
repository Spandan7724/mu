import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { rmSync } from "node:fs";
import type { AnyTool, ToolResult } from "@mu-agent/core";
import {
  type BrowserProfile,
  browserProfile,
  capture,
  choices,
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
<label>Notes <input id="notes" oninput="fetch('/save',{method:'POST'})"></label>
<span role="progressbar" aria-label="Loading" style="display:block;width:34px;height:34px;opacity:0"></span>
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

  test("a registered value can't be read off a picture, typed or shown by the page", async () => {
    const show = async (value: string) => {
      const shown = `${value.slice(0, 4)} ${value.slice(4)}`;
      await run("evaluate", {
        function: `document.getElementById("city").value = "${value}", document.getElementById("hint").innerHTML = "Number <b>${shown}</b>", 1`,
      });
      return Buffer.from(await screenshot(profile)).toString("base64");
    };
    const plain = [await show("41118888"), await show("73926055")];
    expect(plain[0]).not.toBe(plain[1] as string);
    for (const value of ["41118888", "73926055"]) profile.browser.secrets.add(value);
    expect(await show("41118888")).toBe(await show("73926055"));
    const { text } = await run("evaluate", {
      function: `[...document.querySelectorAll("[style*=text-security]")].length`,
    });
    expect(text).toMatch(/\b0\b/);
    await run("evaluate", {
      function: `document.getElementById("city").value = "", document.getElementById("hint").textContent = "As on your passport", 1`,
    });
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
