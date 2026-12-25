import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { describeWithBrowser, tempUserDataDir, testBrowserPath } from "../testing/chrome.ts";
import { endpointAlive } from "./connect.ts";
import { killBrowserProcess, readDevToolsActivePort } from "./launch.ts";
import { ProfileInUseError } from "./lease.ts";
import { BrowserManager } from "./manager.ts";

setDefaultTimeout(30_000);

async function until(condition: () => boolean | Promise<boolean>, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await Bun.sleep(20);
  }
}

describeWithBrowser("BrowserManager in real headless Chrome", () => {
  const userDataDir = tempUserDataDir();
  let manager: BrowserManager;
  let child: ReturnType<typeof Bun.serve>;
  let parent: ReturnType<typeof Bun.serve>;

  beforeAll(() => {
    child = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () =>
        new Response("<title>child</title><button>inner</button>", {
          headers: { "content-type": "text/html" },
        }),
    });
    parent = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () =>
        // A different host name makes the iframe cross-site, hence out of process.
        new Response(
          `<title>parent</title><iframe src="http://localhost:${child.port}/"></iframe>`,
          { headers: { "content-type": "text/html" } },
        ),
    });
    manager = new BrowserManager({
      connect: "managed",
      profileName: "test",
      userDataDir,
      executable: testBrowserPath,
      headless: true,
      viewport: { width: 1280, height: 800 },
      keepOpen: false,
    });
  });

  afterAll(async () => {
    await manager.shutdown({ close: true });
    child.stop(true);
    parent.stop(true);
    rmSync(userDataDir, { recursive: true, force: true });
  });

  test("does not start a browser until a tab is needed", () => {
    expect(manager.status()).toMatchObject({ connected: false, launched: false });
    expect(existsSync(join(userDataDir, "DevToolsActivePort"))).toBe(false);
  });

  test("first use launches and reuses the blank start tab", async () => {
    const tab = await manager.activeTab();
    expect(manager.status()).toMatchObject({ connected: true, launched: true, mode: "managed" });
    expect(manager.status().version).toMatch(/^\d+\./);
    expect(manager.tabs()).toEqual([
      {
        tabId: tab.tabId,
        url: expect.stringMatching(/^(about:blank|chrome:\/\/new-?tab)/),
        title: expect.any(String),
        active: true,
        openedByAgent: true,
      },
    ]);
    expect(await manager.activeTab()).toBe(tab);
  });

  test("opens, switches and closes tabs by short id", async () => {
    const first = await manager.activeTab();
    const second = await manager.openTab("about:blank#two");
    expect(second.tabId).not.toBe(first.tabId);
    expect(manager.tabs().find((tab) => tab.active)?.tabId).toBe(second.tabId);
    expect((await manager.switchTab(first.tabId)).tabId).toBe(first.tabId);
    await manager.closeTab(second.tabId);
    expect(manager.tabs().map((tab) => tab.tabId)).toEqual([first.tabId]);
    await expect(manager.switchTab("t99")).rejects.toThrow('No tab "t99"');
  });

  test("auto-attaches out-of-process iframes with their own session", async () => {
    const tab = await manager.activeTab();
    await tab.session.send("Page.navigate", { url: `http://127.0.0.1:${parent.port}/` });
    const isChild = (frame: { url: string; session: unknown }) =>
      frame.url.startsWith(`http://localhost:${child.port}`) && frame.session !== tab.session;
    await until(() => tab.frames.list().some(isChild));
    const frame = tab.frames.list().find(isChild);
    if (!frame) throw new Error("iframe frame missing");
    expect(frame.session).not.toBe(tab.session);
    expect(frame.parentId).toBe(tab.frames.mainFrameId as string);
    let title = "";
    await until(async () => {
      const { result } = await frame.session.send("Runtime.evaluate", {
        expression: "document.title",
        returnByValue: true,
      });
      title = String(result.value);
      return title === "child";
    });
    expect(title).toBe("child");
  });

  test("tracks JavaScript dialogs on the tab", async () => {
    const tab = await manager.activeTab();
    const opened = tab.session.waitFor("Page.javascriptDialogOpening");
    await tab.session.send("Runtime.evaluate", {
      expression: "setTimeout(() => confirm('sure?'))",
    });
    await opened;
    expect(tab.dialog).toEqual({ type: "confirm", message: "sure?" });
    await tab.session.send("Page.handleJavaScriptDialog", { accept: true });
    await until(() => tab.dialog === undefined);
  });

  test("stop aborts in-flight CDP work", async () => {
    const tab = await manager.activeTab();
    const pending = tab.session.send(
      "Runtime.evaluate",
      { expression: "new Promise(() => {})", awaitPromise: true },
      { signal: manager.actionSignal() },
    );
    manager.stop();
    await expect(pending).rejects.toMatchObject({ kind: "aborted" });
  });

  test("a browser crash is reported once and the next call recovers", async () => {
    const before = manager.status().pid;
    killBrowserProcess(before);
    await until(() => !manager.isConnected);
    expect(manager.drainNotices()).toEqual([expect.stringContaining("browser disconnected")]);
    expect(manager.drainNotices()).toEqual([]);
    const tab = await manager.activeTab();
    expect(manager.status()).toMatchObject({ connected: true, launched: true });
    expect(manager.status().pid).not.toBe(before);
    const { result } = await tab.session.send("Runtime.evaluate", {
      expression: "1 + 1",
      returnByValue: true,
    });
    expect(result.value).toBe(2);
  });

  test("a second live session on the profile is refused; the first keeps working", async () => {
    const tab = await manager.activeTab();
    const second = new BrowserManager({ ...manager.options, keepOpen: true });
    const refused = await second.activeTab().catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(ProfileInUseError);
    expect((refused as Error).message).toContain(
      `Browser profile "test" is in use by another mu session (pid ${process.pid}`,
    );
    expect(second.isConnected).toBe(false);
    const { result } = await tab.session.send("Runtime.evaluate", {
      expression: "1 + 1",
      returnByValue: true,
    });
    expect(result.value).toBe(2);
    await second.shutdown();
  });

  test("shutdown detaches by default and closes when asked; the next session re-attaches", async () => {
    const wsUrl = readDevToolsActivePort(userDataDir) as string;
    await manager.shutdown({ close: false });
    expect(await endpointAlive(wsUrl)).toBe(true);
    const kept = new BrowserManager({ ...manager.options, keepOpen: true });
    await kept.activeTab();
    expect(kept.status().launched).toBe(false);
    await kept.shutdown();
    expect(await endpointAlive(wsUrl)).toBe(true);
    await manager.activeTab();
    await manager.shutdown({ close: true });
    await until(async () => !(await endpointAlive(wsUrl)));
  });

  test("a headless session leaves open a visible window it re-attached to", async () => {
    const headedDir = tempUserDataDir();
    const options = { ...manager.options, userDataDir: headedDir, profileName: "headed" };
    // A user agent without "Headless" is how a visible window identifies itself.
    const visible = new BrowserManager({
      ...options,
      keepOpen: true,
      args: ["--user-agent=Mozilla/5.0 (X11; Linux x86_64) Chrome/154.0.0.0 Safari/537.36"],
    });
    await visible.activeTab();
    const wsUrl = readDevToolsActivePort(headedDir) as string;
    await visible.shutdown();
    const headless = new BrowserManager({ ...options, keepOpen: false });
    await headless.activeTab();
    expect(headless.status().launched).toBe(false);
    await headless.shutdown();
    expect(await endpointAlive(wsUrl)).toBe(true);
    await visible.activeTab();
    await visible.shutdown({ close: true });
    await until(async () => !(await endpointAlive(wsUrl)));
    rmSync(headedDir, { recursive: true, force: true });
  });

  test("extra launch flags reach the browser, and a session asking for other flags relaunches it", async () => {
    const proxied: string[] = [];
    // Answers every request itself, so a page loads only if it came through the proxy.
    const proxy = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (request) => {
        proxied.push(request.url);
        return new Response("<title>via proxy</title><h1>served by the proxy</h1>", {
          headers: { "content-type": "text/html" },
        });
      },
    });
    const dir = tempUserDataDir();
    const options = {
      ...manager.options,
      userDataDir: dir,
      profileName: "proxied",
      keepOpen: true,
    };
    const flags = [`--proxy-server=http://127.0.0.1:${proxy.port}`];
    try {
      const first = new BrowserManager({ ...options, args: flags });
      const tab = await first.activeTab();
      await tab.session.send("Page.navigate", { url: "http://jobs.example.test/search" });
      await until(async () => {
        const title = await tab.session.send("Runtime.evaluate", {
          expression: "document.title",
          returnByValue: true,
        });
        return title.result.value === "via proxy";
      }, 10_000);
      expect(proxied).toContain("http://jobs.example.test/search");
      expect(first.status().launched).toBe(true);
      await first.shutdown();

      const same = new BrowserManager({ ...options, args: flags });
      await same.activeTab();
      expect(same.status().launched).toBe(false);
      await same.shutdown();

      const noFlags = new BrowserManager(options);
      await noFlags.activeTab();
      expect(noFlags.status().launched).toBe(false);
      await noFlags.shutdown();

      const other = new BrowserManager({ ...options, args: ["--lang=fr"] });
      await other.activeTab();
      expect(other.status().launched).toBe(true);
      await other.shutdown({ close: true });
    } finally {
      proxy.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a session held by another process is refused until that process dies", async () => {
    const holder = Bun.spawn(
      [
        "bun",
        "-e",
        `const { BrowserManager } = await import(${JSON.stringify(join(import.meta.dir, "manager.ts"))});
         const m = new BrowserManager(${JSON.stringify({ ...manager.options, keepOpen: true })});
         await m.activeTab();
         console.log("ready");
         setInterval(() => {}, 1000);`,
      ],
      { stdout: "pipe", stderr: "inherit" },
    );
    const reader = holder.stdout.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain("ready");
    const other = new BrowserManager({ ...manager.options, keepOpen: true });
    const refused = await other.activeTab().catch((error: unknown) => error);
    expect((refused as Error).message).toContain(`(pid ${holder.pid}`);
    holder.kill("SIGKILL");
    await holder.exited;
    await other.activeTab();
    expect(other.status()).toMatchObject({ connected: true, launched: false });
    await other.shutdown({ close: true });
  });
});
