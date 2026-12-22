import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { codingProfile } from "@mu/profile-coding";
import { SESSION_VERSION, SessionTree, userMessage } from "@mu-agent/core";
import { Customizations } from "../src/customizations.ts";
import { sessionStoreForProfile } from "../src/profiles.ts";

const root = await mkdtemp(join(tmpdir(), "mu-upgrade-"));
const source = join(import.meta.dir, "../src/main.ts");
const [previous = source, built = join(import.meta.dir, "../dist/mu.js")] = process.argv.slice(2);
try {
  const profile = await codingProfile({ root, home: root });
  const store = await sessionStoreForProfile(profile, join(root, ".mu/sessions"));
  const tree = new SessionTree({
    type: "session",
    version: SESSION_VERSION,
    id: "original",
    createdAt: new Date().toISOString(),
    profile: profile.name,
    environment: {},
  });
  tree.appendMessage(userMessage("upgrade-marker"));
  await store.save("original", tree);
  const path = join(root, ".mu/extensions/meter.js");
  const original = await Bun.file(join(import.meta.dir, "customization-v1/meter.js")).text();
  await Bun.write(path, original);
  const catalog = new Customizations(root, "coding", root, true);
  await catalog.manage(`approve meter ${(await catalog.manage("review meter")).split(" ").at(-1)}`);
  async function launch(entry: string, mode: string, setup = false) {
    let output = "";
    const child = Bun.spawn(
      [
        ...(entry.endsWith(".js") || entry.endsWith(".ts") ? [process.execPath] : []),
        resolve(entry),
        "--no-checkpoints",
        "--resume",
        "original",
        "--tui-mode",
        mode,
      ],
      {
        cwd: root,
        env: { HOME: root, PATH: process.env.PATH, NO_COLOR: "1", TERM: "xterm" },
        terminal: {
          cols: 120,
          rows: 30,
          data(_, bytes) {
            output += new TextDecoder().decode(bytes);
          },
        },
      },
    );
    const terminal = child.terminal;
    assert(terminal);
    const wait = async (text: string) => {
      const end = Date.now() + 6000;
      while (Date.now() < end && child.exitCode === null && !output.includes(text))
        await Bun.sleep(20);
      assert(output.includes(text), `Missing ${text} in ${entry} ${mode}: ${output.slice(-1800)}`);
    };
    const collapsed = async () => {
      await wait("ctx ");
      if (mode === "fullscreen") assert.match(Bun.stripANSI(output), /ctx [0-9]+% +ctx [0-9]+% of/);
      else assert.match(Bun.stripANSI(output), /ctx [0-9]+%/);
    };
    try {
      await wait("upgrade-marker");
      if (setup) {
        await wait("Context [");
        for (const cmd of ["move meter/usage footer.right", "collapse meter/usage"]) {
          output = "";
          terminal.write(`/layout ${cmd}\r`);
          await wait("Layout saved");
          await Bun.sleep(100);
        }
        for (let i = 0; i < 2; i++) {
          output = "";
          terminal.write("/reload-extensions\r");
          await wait("\x1b[?1049h");
          await wait("upgrade-marker");
          await collapsed();
        }
      } else await collapsed();
      assert.equal(await Bun.file(path).text(), original);
      assert.deepEqual(await store.list(), ["original"]);
      console.log("passed", entry, mode);
    } finally {
      child.kill();
      await child.exited;
      terminal.close();
    }
  }
  await launch(previous, "fullscreen", true);
  await launch(source, "inline");
  await launch(built, "fullscreen");
  await launch(built, "inline");
  await launch(previous, "fullscreen");
} finally {
  await rm(root, { recursive: true, force: true });
}
