import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { rmSync } from "node:fs";
import type { AnyTool, ToolResult } from "@mu-agent/core";
import {
  type BrowserProfile,
  browserProfile,
  capture,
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
<button type="button" id="next">Next</button></form><p id="echo"></p>
<script>
const combo=document.getElementById("combo"),list=document.getElementById("list");
combo.onclick=()=>{list.hidden=false;combo.setAttribute("aria-expanded","true")};
for(const o of list.children)o.onclick=()=>{combo.textContent=o.textContent;list.hidden=true;combo.setAttribute("aria-expanded","false")};
document.getElementById("next").onclick=()=>{
  const g=document.querySelector("[name=g]:checked"),d=document.getElementById("dis");
  document.getElementById("echo").textContent="Gender: "+(g?g.parentElement.textContent.trim():"");
  const again=document.querySelector("fieldset");again.replaceWith(again.cloneNode(true));
};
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
  const find = async (role: string, name: string, reveal = false) =>
    nodes((await capture(profile, reveal ? { reveal } : {})).root).find(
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
    const [ok, bad] = await hostFill(profile, [
      { ref: name.ref as string, value: "Ada Lovelace" },
      { ref: (await find("combobox", "Disability")).ref as string, value: "Maybe" },
    ]);
    expect(ok).toEqual({ ref: name.ref as string, ok: true });
    expect(bad?.problem).toContain("Yes, I have one");
    expect((await find("textbox", "Full name")).value).toBe("Ada Lovelace");
  });

  test("private answers never show in what the agent reads, and it cannot touch them", async () => {
    const before = await run("snapshot", { scope: "full" });
    const radio = await find("radio", "Female");
    const filled = await hostFill(
      profile,
      [
        { ref: radio.ref as string, value: true },
        { ref: (await find("combobox", "Disability")).ref as string, value: "No, I do not" },
        { ref: (await find("combobox", "Community")).ref as string, value: "Beta group" },
      ],
      { private: true },
    );
    expect(filled.map((one) => one.ok)).toEqual([true, true, true]);

    const after = await run("snapshot", { scope: "full" });
    const lines = (text: string, name: string) =>
      text.split("\n").filter((line) => line.includes(name));
    expect(lines(before.text, "Female")).toEqual(lines(after.text, "Female"));
    expect(lines(after.text, '"Female"')[0]?.replace("Female", "Male")).toContain(
      lines(after.text, '"Male"')[0]
        ?.replace(/\[ref=.*/, "")
        .trim() as string,
    );
    for (const reply of [after, await run("read_page", {}), await run("find", { text: "group" })]) {
      expect(reply.raw).not.toContain("Beta group");
      expect(reply.raw).not.toContain("checked");
      expect(reply.raw).not.toContain('value=\\"No, I do not');
    }
    expect((await run("screenshot", {})).image).toBe(false);
    expect((await run("evaluate", { script: "document.body.innerText" })).text).toContain("is off");
    expect((await run("click", { ref: radio.ref })).text).toContain("filled privately");
    const city = await find("textbox", "City");
    expect((await run("type", { ref: city.ref, text: "Pune" })).text).toContain("Pune");

    // The host still sees what is there, to check it.
    expect((await find("radio", "Female", true)).states.checked).toBe("true");
    expect((await find("combobox", "Disability", true)).value).toBe("No, I do not");
    expect((await screenshot(profile)).length).toBeGreaterThan(1_000);
  });

  test("an answer the page repeats or redraws stays masked", async () => {
    await run("click", { ref: (await find("button", "Next")).ref });
    const reply = await run("snapshot", { scope: "full" });
    expect(reply.text).toContain("Gender: ••••");
    expect(reply.raw).not.toContain("checked");
  });
});
