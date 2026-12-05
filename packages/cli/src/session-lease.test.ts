import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileSessionStore } from "@mu-agent/agent";
import { SESSION_VERSION, SessionTree, userMessage } from "@mu-agent/core";
import {
  acquireSessionOwnership,
  agentViewPaths,
  ownershipPath,
  SessionBusyError,
} from "./agent-view-store.ts";
import { SessionLeases, sessionOwnerState } from "./session-lease.ts";

const DEAD_PID = 2_147_483_647;
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "mu-lease-test-"));
  roots.push(value);
  return value;
}

function tree(id: string, text: string): SessionTree {
  const session = new SessionTree({
    type: "session",
    version: SESSION_VERSION,
    id,
    createdAt: new Date(0).toISOString(),
    profile: "coding",
    environment: {},
  });
  session.appendMessage(userMessage(text));
  return session;
}

async function markDead(paths: ReturnType<typeof agentViewPaths>, sessionId: string) {
  const path = ownershipPath(paths, sessionId);
  const data = JSON.parse(await readFile(path, "utf8"));
  await writeFile(path, `${JSON.stringify({ ...data, supervisorPid: DEAD_PID })}\n`);
}

describe("session leases", () => {
  test("a second writer is refused until the first releases", async () => {
    const paths = agentViewPaths(await root());
    const first = new SessionLeases("tui", paths);
    const second = new SessionLeases("headless", paths);
    await first.claim("s1");
    await first.claim("s1");
    const refused = await second.claim("s1").catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(SessionBusyError);
    expect((refused as Error).message).toContain("open in another mu process (tui");
    await first.releaseAll();
    await second.claim("s1");
    expect(second.holds("s1")).toBe(true);
  });

  test("a lease left by a process that exited is taken over", async () => {
    const paths = agentViewPaths(await root());
    await new SessionLeases("rpc", paths).claim("s1");
    await markDead(paths, "s1");
    expect((await sessionOwnerState("s1", paths)).kind).toBe("free");
    const next = new SessionLeases("tui", paths);
    await next.claim("s1");
    expect(next.holds("s1")).toBe(true);
  });

  test("this process's own lease is no conflict; agent view cannot take a live one", async () => {
    const paths = agentViewPaths(await root());
    const leases = new SessionLeases("tui", paths);
    await leases.claim("s1");
    expect((await sessionOwnerState("s1", paths)).kind).toBe("free");
    await expect(
      acquireSessionOwnership(paths, "s1", { recoverStale: true }),
    ).rejects.toBeInstanceOf(SessionBusyError);
  });

  test("agent view takes over a dead terminal lease without recovery", async () => {
    const paths = agentViewPaths(await root());
    await new SessionLeases("tui", paths).claim("s1");
    await markDead(paths, "s1");
    const owner = await acquireSessionOwnership(paths, "s1");
    expect(owner.surface).toBeUndefined();
    expect((await sessionOwnerState("s1", paths)).kind).toBe("agent-view");
  });

  test("keepOnly releases the sessions the conversation left", async () => {
    const paths = agentViewPaths(await root());
    const leases = new SessionLeases("tui", paths);
    await leases.claim("old");
    await leases.claim("new");
    await leases.keepOnly("new");
    expect(leases.holds("old")).toBe(false);
    expect(leases.holds("new")).toBe(true);
    await new SessionLeases("rpc", paths).claim("old");
  });

  test("a store whose session is leased elsewhere refuses to write it", async () => {
    const base = await root();
    const paths = agentViewPaths(join(base, "agents"));
    const sessions = join(base, "sessions");
    const owner = new SessionLeases("tui", paths);
    const ownerStore = new FileSessionStore({ root: sessions, claim: (id) => owner.claim(id) });
    await ownerStore.save("s1", tree("s1", "first"));

    const other = new SessionLeases("tui", paths);
    const otherStore = new FileSessionStore({ root: sessions, claim: (id) => other.claim(id) });
    await expect(otherStore.save("s1", tree("s1", "second"))).rejects.toBeInstanceOf(
      SessionBusyError,
    );
    const saved = await ownerStore.load("s1");
    expect(saved?.messagesAt().map((message) => message.content)).toEqual([
      [{ type: "text", text: "first" }],
    ]);
  });
});
