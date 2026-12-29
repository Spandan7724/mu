// The hidden screen: an ordinary Chrome window nobody sees, looked at and used through the host.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, statSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { act, browserProfile, picture, toPopup } from "../index.ts";
import { tempUserDataDir, testBrowserPath } from "../testing/chrome.ts";
import { until } from "../testing/wait.ts";
import { connectManaged, endpointAlive } from "./connect.ts";
import { killBrowserProcess, launchBrowser } from "./launch.ts";
import { hiddenScreenAvailable } from "./screen.ts";

setDefaultTimeout(30_000);

const FRAME = `<body style="margin:0"><input id="f" style="position:absolute;left:0;top:0;width:200px;height:40px"></body>
<script>document.getElementById("f").oninput=(e)=>parent.postMessage(e.target.value,"*")</script>`;
const page = (
  other: string,
) => `<!doctype html><title>Check</title><body style="margin:0;height:3000px">
<input id="a" style="position:absolute;left:20px;top:20px;width:200px;height:40px">
<div id="box" style="position:absolute;left:20px;top:100px;width:100px;height:50px;background:gold"></div>
<a href="/popup" target="_blank" style="position:absolute;left:20px;top:200px;width:100px;height:30px">open</a>
<iframe src="${other}/frame" style="position:absolute;left:300px;top:20px;width:300px;height:100px;border:0"></iframe>
<script>const seen=[];const box=document.getElementById("box");
for(const t of ["mousedown","mousemove","mouseup","click","dblclick"])box.addEventListener(t,(e)=>seen.push(t+(e.isTrusted?"":"!")+(e.buttons)));
onmessage=(e)=>{window.framed=e.data}</script>`;

const run = testBrowserPath && hiddenScreenAvailable() ? describe : describe.skip;
run("a browser on a hidden screen", () => {
  let server: ReturnType<typeof Bun.serve>;
  let profile: Awaited<ReturnType<typeof browserProfile>>;
  const home = tempUserDataDir();
  const open = (more: object = {}) =>
    browserProfile({ home, hidden: true, executable: testBrowserPath, ...more });
  const read = async (expression: string) => {
    const tab = await profile.browser.activeTab();
    const { result } = await tab.session.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
    });
    return result.value;
  };
  beforeAll(async () => {
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) => {
        const { pathname, port } = new URL(request.url);
        const body =
          pathname === "/frame"
            ? FRAME
            : pathname === "/popup"
              ? "<title>Popup</title><body style='background:teal'>popup"
              : page(`http://localhost:${port}`);
        return new Response(body, { headers: { "content-type": "text/html" } });
      },
    });
    profile = await open();
    await profile.browser.openTab(`http://127.0.0.1:${server.port}/`);
    await until(
      async () => (await read("document.readyState + document.title")) === "completeCheck",
    );
  });
  afterAll(async () => {
    await profile.browser.shutdown({ close: true });
    server.stop(true);
  });

  test("it is an ordinary window with focus and graphics, and only this user can look at it", async () => {
    expect(profile.browser.status()).toMatchObject({ headless: false, hidden: true });
    expect(await read("navigator.userAgent")).not.toContain("Headless");
    expect(await read("document.hasFocus() && document.visibilityState")).toBe("visible");
    expect(await read("!!document.createElement('canvas').getContext('webgl')")).toBe(true);
    const auth = join(profile.config.userDataDir, "mu-screen-auth");
    expect(statSync(auth).mode & 0o777).toBe(0o600);
  });

  test("the user sees the page and uses it: mouse, drag, wheel, text and keys", async () => {
    const shown = await picture(profile);
    expect(shown?.jpeg.slice(0, 2)).toEqual(new Uint8Array([0xff, 0xd8]));
    expect(shown?.width).toBeGreaterThan(1000);
    expect(shown?.title).toBe("Check");
    const press = async (x: number, y: number) => {
      await act(profile, { kind: "down", x, y });
      await act(profile, { kind: "up", x, y });
    };
    await press(50, 40);
    await act(profile, { kind: "text", text: "48 21" });
    await act(profile, { kind: "key", key: "Backspace" });
    expect(await read("document.getElementById('a').value")).toBe("48 2");
    await act(profile, { kind: "down", x: 30, y: 110 });
    await act(profile, { kind: "move", x: 60, y: 120, held: true });
    await act(profile, { kind: "up", x: 60, y: 120 });
    expect(await read("seen.join()")).toBe("mousedown1,mousemove1,mouseup0,click0");
    await act(profile, { kind: "wheel", x: 400, y: 400, dx: 0, dy: 300 });
    await until(async () => (await read("scrollY")) > 200);
    await act(profile, { kind: "wheel", x: 400, y: 400, dx: 0, dy: -2000 });
    await until(async () => (await read("scrollY")) === 0);
  });

  test("another site's frame on the page, as captchas use, takes clicks and typing", async () => {
    await act(profile, { kind: "down", x: 350, y: 40 });
    await act(profile, { kind: "up", x: 350, y: 40 });
    await act(profile, { kind: "text", text: "inside" });
    await until(async () => (await read("window.framed")) === "inside");
  });

  test("a pop-up is shown while it is open, then the page again", async () => {
    const since = Date.now();
    await act(profile, { kind: "down", x: 40, y: 210 });
    await act(profile, { kind: "up", x: 40, y: 210 });
    await until(async () => {
      await toPopup(profile, since);
      return (await picture(profile))?.title === "Popup";
    });
    const popup = profile.browser.status().activeTab;
    await profile.browser.closeTab(popup?.tabId ?? "");
    await profile.browser.activeTab();
    expect((await picture(profile))?.title).toBe("Check");
  });

  test("a hidden request leaves a running visible browser alone", async () => {
    const options = {
      userDataDir: tempUserDataDir(),
      headless: false,
      viewport: { width: 1280, height: 800 },
      path: testBrowserPath as string,
    };
    // Host the visible window on an isolated display in CI. A direct launch has no mu metadata.
    const endpoint = await launchBrowser({
      ...options,
      hidden: process.env.MU_TEST_HEADED !== "1",
    });
    try {
      await expect(connectManaged({ ...options, hidden: true })).rejects.toThrow("visible window");
      expect(await endpointAlive(endpoint.wsUrl)).toBe(true);
    } finally {
      killBrowserProcess(endpoint.pid);
    }
  });

  test("starting a screen leaves the socket of a display in use alone", async () => {
    // Without a lock file, on the first number an X server would try.
    const path = (display: number) => `/tmp/.X11-unix/X${display}`;
    let display = 0;
    while (existsSync(path(display))) display++;
    const desktop = createServer();
    await new Promise<void>((resolve) => desktop.listen(path(display), resolve));
    const socket = statSync(path(display)).ino;
    try {
      const endpoint = await launchBrowser({
        path: testBrowserPath as string,
        userDataDir: tempUserDataDir(),
        hidden: true,
        headless: false,
        viewport: { width: 1280, height: 800 },
      });
      killBrowserProcess(endpoint.pid);
      expect(endpoint.hidden).toBe(true);
      expect(existsSync(path(display)) && statSync(path(display)).ino).toBe(socket);
    } finally {
      await new Promise((resolve) => desktop.close(resolve));
    }
  });

  test("cancelling while Xvfb starts never launches Chrome", async () => {
    const userDataDir = tempUserDataDir();
    const controller = new AbortController();
    const launching = launchBrowser({
      path: testBrowserPath as string,
      userDataDir,
      hidden: true,
      headless: false,
      viewport: { width: 1280, height: 800 },
      signal: controller.signal,
    });
    controller.abort();
    await expect(launching).rejects.toMatchObject({ kind: "aborted" });
    await until(() => Bun.spawnSync(["pgrep", "-f", userDataDir]).exitCode === 1);
  });

  test("a cancelled connection cleans up a newly launched browser and screen", async () => {
    const userDataDir = tempUserDataDir();
    const controller = new AbortController();
    await expect(
      connectManaged({
        userDataDir,
        hidden: true,
        headless: false,
        signal: controller.signal,
        viewport: { width: 1280, height: 800 },
        launcher: {
          discover: async () => ({
            path: testBrowserPath as string,
            channel: "chrome",
            product: "Google Chrome",
            version: "1",
          }),
          launch: async (options) => {
            const endpoint = await launchBrowser(options);
            controller.abort();
            return endpoint;
          },
        },
      }),
    ).rejects.toMatchObject({ kind: "aborted" });
    await until(() => Bun.spawnSync(["pgrep", "-f", userDataDir]).exitCode === 1);
  });

  test("the screen ends with its browser", async () => {
    const other = await browserProfile({
      home: tempUserDataDir(),
      hidden: true,
      executable: testBrowserPath,
    });
    await other.browser.openTab("about:blank");
    // Its Xvfb is the one started with this profile's own key.
    const screens = () =>
      Bun.spawnSync(["pgrep", "-f", `Xvfb.*${other.config.userDataDir}`]).stdout.toString();
    expect(screens()).not.toBe("");
    await other.browser.shutdown({ close: true });
    await until(() => screens() === "");
  });

  test.skipIf(!Bun.which("setpriv"))(
    "nothing is left when the program is killed, unless it is to stay open",
    async () => {
      const left = async (keepOpen: boolean) => {
        const home = tempUserDataDir();
        const program = Bun.spawn(
          [
            process.execPath,
            "-e",
            `const { browserProfile } = await import(${JSON.stringify(join(import.meta.dir, "../index.ts"))});
const own = await browserProfile(${JSON.stringify({ home, hidden: true, keepOpen, executable: testBrowserPath })});
await own.browser.openTab("about:blank"); console.log("open"); setInterval(() => {}, 1000);`,
          ],
          { stdout: "pipe", stderr: "inherit" },
        );
        await program.stdout.getReader().read();
        const running = () => Bun.spawnSync(["pgrep", "-f", home]).stdout.toString().trim();
        program.kill("SIGKILL");
        await program.exited;
        return { home, running };
      };
      const [closed, kept] = await Promise.all([left(false), left(true)]);
      await until(() => closed.running() === "");
      expect(kept.running()).not.toBe("");
      const again = await browserProfile({
        home: kept.home,
        hidden: true,
        executable: testBrowserPath,
      });
      await again.browser.openTab("about:blank");
      await again.browser.shutdown({ close: true });
      await until(() => kept.running() === "");
    },
  );
});
