import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import {
  type AgentMessage,
  type AnyTool,
  runLoop,
  type ToolResult,
  userMessage,
} from "@mu-agent/core";
import { FakeProvider, fakeModel } from "@mu-agent/core/testing";
import type { BrowserManager } from "../browser/manager.ts";
import { CdpError } from "../cdp/connection.ts";
import { type BrowserProfile, browserProfile } from "../index.ts";
import { describeWithBrowser, tempUserDataDir, testBrowserPath } from "../testing/chrome.ts";
import { type FixtureSite, startFixtureSite } from "../testing/fixture-site.ts";
import { pageOutcomes, stableText } from "./outcome.ts";

setDefaultTimeout(60_000);

const textOf = (result: ToolResult) =>
  result.content.map((block) => (block.type === "text" ? block.text : "")).join("");

describe("page tool outcomes without a browser", () => {
  const noBrowser = { currentTab: () => undefined } as unknown as BrowserManager;
  const failing = (name: string, errors: Error[]): AnyTool => ({
    name,
    description: "",
    inputSchema: {},
    execute: async () => {
      const error = errors.shift();
      if (error) throw error;
      return { content: [{ type: "text", text: "read it" }] };
    },
  });
  const timeout = () => new CdpError("timeout", "Runtime.evaluate", "timed out after 5000 ms");

  test("a protocol timeout reaches the model as plain words", async () => {
    const result = await pageOutcomes(failing("click", [timeout()]), noBrowser).execute(
      "c",
      {},
      new AbortController().signal,
    );
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(
      "the page did not respond in time (it may be busy loading or running scripts); wait a moment, then try again",
    );
  });

  test("a read that times out is tried once more by itself", async () => {
    const once = await pageOutcomes(failing("read_page", [timeout()]), noBrowser).execute(
      "c",
      {},
      new AbortController().signal,
    );
    expect(textOf(once)).toBe("read it");
    const twice = await pageOutcomes(
      failing("read_page", [timeout(), timeout()]),
      noBrowser,
    ).execute("c", {}, new AbortController().signal);
    expect(textOf(twice)).toStartWith("the page did not respond in time");
  });

  test("other errors are left alone", async () => {
    const plain = pageOutcomes(failing("click", [new Error("boom")]), noBrowser);
    await expect(plain.execute("c", {}, new AbortController().signal)).rejects.toThrow("boom");
  });

  test("per-load noise does not change the stable text; content does", () => {
    const page = (ray: string, ms: number, q: string) =>
      `navigated to https://www.indeed.com/jobs?q=${q}\nRay ID: ${ray}\nAnswered in ${ms} ms\n- link "Jobs" [ref=e12]`;
    expect(stableText(page("8f2e1a3b4c5d6e7f", 412, "python"))).toBe(
      stableText(page("9a0b1c2d3e4f5061", 87, "rust+remote")),
    );
    expect(stableText('- heading "Laptops"\n- link "Page 2"')).not.toBe(
      stableText('- heading "Phones"\n- link "Page 2"'),
    );
  });
});

describeWithBrowser("page tool outcomes in real headless Chrome", () => {
  const home = tempUserDataDir();
  let site: FixtureSite;
  let profile: BrowserProfile;
  const tool = (name: string) => {
    const found = profile.toolset.find((candidate) => candidate.name === name);
    if (!found) throw new Error(`no tool ${name}`);
    return found;
  };
  const run = (name: string, args: Record<string, unknown>) =>
    tool(name).execute("call", args, new AbortController().signal) as Promise<ToolResult>;

  beforeAll(async () => {
    site = startFixtureSite();
    profile = await browserProfile({
      home,
      headless: true,
      keepOpen: false,
      vision: "off",
      downloadsDir: join(home, "downloads"),
      workspace: home,
      ...(testBrowserPath ? { executable: testBrowserPath } : {}),
    });
  });

  afterAll(async () => {
    await profile.browser.shutdown({ close: true });
    site.stop();
    rmSync(home, { recursive: true, force: true });
  });

  test("a refused load says so once per page, counting refusals per host", async () => {
    const first = await run("navigate", { url: `${site.origin}/blocked?q=python` });
    const host = new URL(site.origin).host;
    expect(textOf(first)).toContain(
      `note: ${host} answered with HTTP 403: it refused this browser (a block or check page, not the content).`,
    );
    const again = await run("read_page", {});
    expect(textOf(again)).not.toContain("refused");
    const second = await run("navigate", { url: `${site.origin}/blocked?q=rust` });
    expect(textOf(second)).toContain(`note: ${host} has refused this browser 2 times this session`);
    for (const result of [first, second]) {
      expect(textOf(result)).toContain("If the page shows a CAPTCHA, leave it for the user.");
      expect(textOf(result)).toContain("use another source");
      expect(textOf(result)).not.toMatch(/hand[ -]?off/i);
    }
    const fine = await run("navigate", { url: site.url("form-basic") });
    expect(textOf(fine)).not.toContain("refused");
    expect(textOf(fine)).not.toContain("HTTP");
  });

  test("the loop key ignores what changes per load and keeps what differs between pages", async () => {
    const a = await run("navigate", { url: `${site.origin}/blocked?q=a` });
    const b = await run("navigate", { url: `${site.origin}/blocked?q=b` });
    const other = await run("navigate", { url: `${site.crossOrigin}/blocked?q=a` });
    expect(textOf(a)).not.toBe(textOf(b));
    expect(a.loopKey).toBeDefined();
    expect(a.loopKey).toBe(b.loopKey);
    expect(other.loopKey).not.toBe(a.loopKey);
    const form = await run("navigate", { url: site.url("form-basic") });
    const modal = await run("navigate", { url: site.url("modal") });
    expect(form.loopKey).not.toBe(modal.loopKey);
  });

  test("the agent loop nudges a bounce between two blocked sites with new searches each time", async () => {
    const turns = Array.from({ length: 8 }, (_, i) => ({
      content: [
        {
          type: "toolCall" as const,
          id: `n${i}`,
          name: "navigate",
          arguments: {
            url: `${i % 2 === 0 ? site.origin : site.crossOrigin}/blocked/jobs?q=search-${i}`,
          },
        },
      ],
    }));
    const result = await runLoop(
      [userMessage("find jobs")],
      { messages: [], tools: profile.toolset },
      { provider: new FakeProvider(turns), model: fakeModel, maxTurns: 8 },
      () => {},
    );
    const nudges = result.messages.filter(
      (message: AgentMessage) =>
        message.role === "custom" && message.customType === "system-reminder",
    );
    expect(nudges.length).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(nudges[0])).toContain("repeated the same 2 calls (navigate → navigate)");
  });

  test("a page too busy to answer is reported in plain words, and the action is not lost", async () => {
    await run("navigate", { url: `${site.url("busy-page")}?busy=12000` });
    const start = await run("click", { ref: "e1" });
    const text = textOf(start);
    expect(text).not.toMatch(/Runtime\.|DOM\.|Page\.|Accessibility\./);
    expect(text).toMatch(/did not respond in time/);
    expect(text).toContain('clicked button "Start work"');
    // The page is still frozen: the read is tried twice, then reported plainly.
    const read = await run("read_page", {});
    expect(textOf(read)).not.toMatch(/Runtime\.|DOM\.|Page\.|Accessibility\./);
    if (read.isError) expect(textOf(read)).toStartWith("the page did not respond in time");
  });

  test("a read that times out once succeeds on its own retry", async () => {
    await run("navigate", { url: `${site.url("busy-page")}?onload=7000` });
    await Bun.sleep(500);
    const read = await run("read_page", {});
    expect(read.isError).toBeUndefined();
    expect(textOf(read)).toContain("Status: idle");
  });
});
