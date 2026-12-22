import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codingProfile } from "@mu/profile-coding";
import { SESSION_VERSION, SessionTree, userMessage } from "@mu-agent/core";
import { parseArgs } from "./args.ts";
import { sessionStoreForProfile } from "./profiles.ts";
import { reloadArgs } from "./reload.ts";

test("reload uses live settings instead of the initial session and permissions", () => {
  const args = parseArgs([
    "--resume",
    "old",
    "--allow-all",
    "--thinking",
    "high",
    "--add-dir",
    "other folder",
    "--no-checkpoints",
  ]);
  const next = parseArgs(
    reloadArgs(args, {
      sessionId: "current",
      permissionMode: "default",
      model: "provider/model",
      thinking: undefined,
      tuiMode: "inline",
    }),
  );
  expect(next).toEqual({
    ...args,
    resumeSessionId: "current",
    allowAll: false,
    permissionMode: "default",
    model: "provider/model",
    thinking: undefined,
    tuiMode: "inline",
  });
});

test.skipIf(!process.execve || process.platform === "win32")(
  "reload picks up new and edited extensions in the same conversation",
  async () => {
    const cwd = await mkdtemp(join(tmpdir(), "mu-reload-"));
    const profile = await codingProfile({ root: cwd });
    const store = await sessionStoreForProfile(profile, join(cwd, ".mu/sessions"));
    const tree = new SessionTree({
      type: "session",
      version: SESSION_VERSION,
      id: "original",
      createdAt: new Date().toISOString(),
      profile: profile.name,
      environment: {},
    });
    tree.appendMessage(userMessage("transcript-marker"));
    await store.save("original", tree);
    let output = "";
    const child = Bun.spawn(
      [
        process.execPath,
        join(import.meta.dir, "main.ts"),
        "--no-checkpoints",
        "--resume",
        "original",
      ],
      {
        cwd,
        env: { PATH: process.env.PATH, HOME: cwd, TERM: "xterm", NO_COLOR: "1" },
        terminal: {
          cols: 110,
          rows: 30,
          data(_, data) {
            output += new TextDecoder().decode(data);
          },
        },
      },
    );
    const terminal = child.terminal;
    if (!terminal) throw new Error("Expected a pseudo-terminal");
    const waitFor = async (text: string) => {
      const until = Date.now() + 5000;
      while (!output.includes(text) && child.exitCode === null && Date.now() < until)
        await Bun.sleep(20);
      expect(output).toContain(text);
      output = output.slice(output.indexOf(text) + text.length);
    };
    try {
      await waitFor("transcript-marker");
      for (const version of ["one", "two"]) {
        await Bun.write(
          join(cwd, ".mu/extensions/demo.ts"),
          `export default {
        name: "demo", activate(api) {
          api.registerCommand({name: "demo", description: "test", run: () => ({handled:true, message: "loaded-${version}:"})});
        }
      }`,
        );
        terminal.write("/reload-extensions\r");
        await waitFor("\x1b[?1049h");
        await waitFor("transcript-marker");
        terminal.write("/demo\r");
        await waitFor(`loaded-${version}:`);
        expect(await store.list()).toEqual(["original"]);
      }
    } finally {
      child.kill();
      await child.exited;
      terminal.close();
      await rm(cwd, { recursive: true, force: true });
    }
  },
  25000,
);
