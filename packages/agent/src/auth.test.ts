import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  createCredentialResolver,
  loginOpenAI,
  readAuthFile,
  removeStoredCredential,
  saveApiKey,
} from "./auth.ts";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function authPath(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "mu-auth-"));
  roots.push(root);
  return join(root, ".mu", "auth.json");
}

function jwt(accountId: string, exp = Math.floor(Date.now() / 1_000) + 3_600): string {
  const payload = Buffer.from(
    JSON.stringify({
      exp,
      "https://api.openai.com/auth": { chatgpt_account_id: accountId },
    }),
  ).toString("base64url");
  return `e30.${payload}.signature`;
}

async function completeLocalCallback(authUrl: string): Promise<void> {
  const authorize = new URL(authUrl);
  const redirect = new URL(authorize.searchParams.get("redirect_uri") ?? "");
  redirect.searchParams.set("code", "local-code");
  redirect.searchParams.set("state", authorize.searchParams.get("state") ?? "");
  expect((await fetch(redirect)).status).toBe(200);
}

describe("credential storage", () => {
  test("stores provider-indexed API keys with private permissions", async () => {
    const authFile = await authPath();
    await saveApiKey("anthropic", "sk-ant", { authFile });
    await saveApiKey("openai", "sk-openai", { authFile });

    const file = await readAuthFile({ authFile });
    expect(file.activeProvider).toBe("openai");
    expect(file.providers).toEqual({
      anthropic: { type: "apiKey", apiKey: "sk-ant" },
      openai: { type: "apiKey", apiKey: "sk-openai" },
    });
    if (process.platform !== "win32") {
      expect((await stat(authFile)).mode & 0o777).toBe(0o600);
    }

    const resolver = createCredentialResolver({ authFile });
    expect(await resolver("anthropic")).toEqual({ type: "apiKey", apiKey: "sk-ant" });
    expect(await resolver("google")).toBeUndefined();
  });

  test("does not overwrite a malformed auth file", async () => {
    const authFile = await authPath();
    await writeFile(authFile, "{broken", { encoding: "utf8" }).catch(async () => {
      // The nested .mu directory does not exist until the first store write.
      await saveApiKey("openai", "seed", { authFile });
      await writeFile(authFile, "{broken", "utf8");
    });
    await expect(saveApiKey("openai", "replacement", { authFile })).rejects.toThrow(
      "Could not parse authentication file",
    );
    expect(await readFile(authFile, "utf8")).toBe("{broken");
  });

  test("removes one stored credential and keeps the active provider when it still exists", async () => {
    const authFile = await authPath();
    await saveApiKey("anthropic", "sk-ant", { authFile });
    await saveApiKey("openai", "sk-openai", { authFile });

    expect(await removeStoredCredential("anthropic", { authFile })).toBe(true);
    expect(await readAuthFile({ authFile })).toEqual({
      version: 1,
      activeProvider: "openai",
      providers: {
        openai: { type: "apiKey", apiKey: "sk-openai" },
      },
    });
  });

  test("promotes another stored provider when removing the active credential", async () => {
    const authFile = await authPath();
    await saveApiKey("anthropic", "sk-ant", { authFile });
    await saveApiKey("openai", "sk-openai", { authFile });

    expect(await removeStoredCredential("openai", { authFile })).toBe(true);
    expect(await readAuthFile({ authFile })).toEqual({
      version: 1,
      activeProvider: "anthropic",
      providers: {
        anthropic: { type: "apiKey", apiKey: "sk-ant" },
      },
    });
    expect(await removeStoredCredential("anthropic", { authFile })).toBe(true);
    expect(await readAuthFile({ authFile })).toEqual({ version: 1, providers: {} });
  });

  test("does not create or rewrite the auth file for an unknown credential", async () => {
    const authFile = await authPath();

    expect(await removeStoredCredential("anthropic", { authFile })).toBe(false);
    await expect(readFile(authFile, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("migrates legacy OpenAI OAuth separately from an OpenAI API key", async () => {
    const authFile = await authPath();
    await mkdir(dirname(authFile), { recursive: true });
    await writeFile(
      authFile,
      JSON.stringify({
        version: 1,
        activeProvider: "openai",
        providers: {
          openai: {
            type: "oauth",
            accessToken: "access",
            refreshToken: "refresh",
            expiresAt: Date.now() + 60_000,
            accountId: "account",
          },
        },
      }),
    );

    expect(await readAuthFile({ authFile })).toMatchObject({
      activeProvider: "openai-codex",
      providers: {
        "openai-codex": { type: "oauth", accountId: "account" },
      },
    });

    await saveApiKey("openai", "sk-openai", { authFile });
    const migrated = await readAuthFile({ authFile });
    expect(migrated.activeProvider).toBe("openai");
    expect(migrated.providers).toMatchObject({
      openai: { type: "apiKey", apiKey: "sk-openai" },
      "openai-codex": { type: "oauth", accountId: "account" },
    });
  });
});

describe("OpenAI account login", () => {
  test("accepts the authorization code through the real localhost callback", async () => {
    const authFile = await authPath();
    const exchange: { code: string | null } = { code: null };
    await loginOpenAI({
      app: { name: "notes-app" },
      authFile,
      port: 0,
      onAuthUrl: completeLocalCallback,
      fetch: (async (_input: string | URL | Request, init?: RequestInit) => {
        exchange.code = new URLSearchParams(String(init?.body)).get("code");
        return Response.json({
          access_token: jwt("account-local"),
          refresh_token: "refresh-local",
          expires_in: 3_600,
        });
      }) as typeof fetch,
    });

    expect(exchange.code).toBe("local-code");
    expect((await readAuthFile({ authFile })).providers["openai-codex"]).toMatchObject({
      accountId: "account-local",
    });
  });

  test("uses localhost PKCE and stores the ChatGPT account", async () => {
    const authFile = await authPath();
    let authorize: URL | undefined;
    let callbackState: string | undefined;
    let tokenBody: URLSearchParams | undefined;
    const tokenFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      tokenBody = new URLSearchParams(String(init?.body));
      return Response.json({
        access_token: jwt("account-123"),
        refresh_token: "refresh-1",
        id_token: jwt("account-123"),
        expires_in: 3_600,
      });
    }) as typeof fetch;

    const result = await loginOpenAI({
      app: { name: "notes-app" },
      authFile,
      fetch: tokenFetch,
      callbackServer: async (state) => {
        callbackState = state;
        return {
          redirectUri: "http://localhost:1455/auth/callback",
          callback: Promise.resolve("authorization-code"),
          close: () => {},
        };
      },
      onAuthUrl: (url) => {
        authorize = new URL(url);
      },
    });

    expect(result).toEqual({ provider: "openai-codex", accountId: "account-123" });
    expect(authorize?.origin).toBe("https://auth.openai.com");
    expect(authorize?.pathname).toBe("/oauth/authorize");
    expect(authorize?.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authorize?.searchParams.get("originator")).toBe("notes-app");
    expect(authorize?.searchParams.get("redirect_uri")).toBe("http://localhost:1455/auth/callback");
    expect(authorize?.searchParams.get("state")).toBe(callbackState);
    expect(tokenBody?.get("grant_type")).toBe("authorization_code");
    expect(tokenBody?.get("code")).toBe("authorization-code");
    expect(tokenBody?.get("code_verifier")?.length).toBeGreaterThan(40);
    expect(
      createHash("sha256")
        .update(tokenBody?.get("code_verifier") ?? "")
        .digest("base64url"),
    ).toBe(authorize?.searchParams.get("code_challenge") ?? "");

    const file = await readAuthFile({ authFile });
    expect(file.activeProvider).toBe("openai-codex");
    expect(file.providers["openai-codex"]).toMatchObject({
      type: "oauth",
      refreshToken: "refresh-1",
      accountId: "account-123",
    });
  });

  test("refreshes once for concurrent requests and persists rotated tokens", async () => {
    const authFile = await authPath();
    let refreshCalls = 0;
    const now = Date.now();
    const tokenFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      const contentType = new Headers(init?.headers).get("content-type");
      if (contentType === "application/json") {
        refreshCalls++;
        expect(JSON.parse(String(init?.body))).toEqual({
          client_id: "app_EMoamEEZ73f0CkXaXp7hrann",
          grant_type: "refresh_token",
          refresh_token: "refresh-old",
        });
        return Response.json({
          access_token: jwt("account-123", Math.floor(now / 1_000) + 3_600),
          refresh_token: "refresh-new",
          expires_in: 3_600,
        });
      }
      return Response.json({
        access_token: jwt("account-123", Math.floor(now / 1_000) - 10),
        refresh_token: "refresh-old",
        expires_in: 0,
      });
    }) as typeof fetch;

    await loginOpenAI({
      app: { name: "notes-app" },
      authFile,
      fetch: tokenFetch,
      now: () => now,
      callbackServer: async () => ({
        redirectUri: "http://localhost:1455/auth/callback",
        callback: Promise.resolve("authorization-code"),
        close: () => {},
      }),
    });
    await saveApiKey("openai", "sk-direct", { authFile });
    const resolver = createCredentialResolver({ authFile, fetch: tokenFetch, now: () => now });
    const [first, second] = await Promise.all([resolver("openai-codex"), resolver("openai-codex")]);

    expect(first).toEqual(second);
    expect(first).toMatchObject({
      type: "oauth",
      accountId: "account-123",
    });
    expect(refreshCalls).toBe(1);
    expect(first).not.toHaveProperty("headers");
    expect(await resolver("openai-codex")).toEqual(first);
    const named = createCredentialResolver({ authFile, app: { name: "notes-app" } });
    expect(await named("openai-codex")).toMatchObject({ headers: { originator: "notes-app" } });
    expect(await named("openai")).toEqual({ type: "apiKey", apiKey: "sk-direct" });
    const stored = await readAuthFile({ authFile });
    expect(stored.activeProvider).toBe("openai");
    expect(stored.providers.openai).toEqual({ type: "apiKey", apiKey: "sk-direct" });
    expect(stored.providers["openai-codex"]).toMatchObject({
      refreshToken: "refresh-new",
    });
  });
});

describe("credential refresh across processes", () => {
  test("one process refreshes a rotating token; the other takes the stored result", async () => {
    const authFile = await authPath();
    const root = dirname(dirname(authFile));
    let current = "refresh-0";
    let refreshes = 0;
    let rejected = 0;
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        const body = (await request.json()) as { refresh_token?: string };
        if (body.refresh_token !== current) {
          rejected++;
          return Response.json({ error: "invalid_grant" }, { status: 400 });
        }
        refreshes++;
        await Bun.sleep(300);
        current = `refresh-${refreshes}`;
        return Response.json({
          access_token: jwt("account-123"),
          refresh_token: current,
          expires_in: 3_600,
        });
      },
    });
    try {
      await mkdir(dirname(authFile), { recursive: true });
      await writeFile(
        authFile,
        JSON.stringify({
          version: 1,
          providers: {
            "openai-codex": {
              type: "oauth",
              accessToken: jwt("account-123", Math.floor(Date.now() / 1_000) - 10),
              refreshToken: "refresh-0",
              expiresAt: Date.now() - 10_000,
              accountId: "account-123",
            },
          },
        }),
        { mode: 0o600 },
      );
      const script = join(root, "resolve.ts");
      await writeFile(
        script,
        `import { createCredentialResolver } from ${JSON.stringify(join(import.meta.dir, "auth.ts"))};
const resolve = createCredentialResolver({ authFile: process.argv[2], openAiIssuer: process.argv[3] });
const credential = await resolve("openai-codex");
process.stdout.write(credential?.type === "oauth" ? credential.accessToken : "none");
`,
      );
      const children = Array.from({ length: 3 }, () =>
        Bun.spawn([process.execPath, script, authFile, server.url.origin], {
          stdout: "pipe",
          stderr: "pipe",
        }),
      );
      const results = await Promise.all(
        children.map(async (child) => ({
          code: await child.exited,
          out: await new Response(child.stdout).text(),
          err: await new Response(child.stderr).text(),
        })),
      );
      expect(results.map((result) => [result.code, result.err])).toEqual([
        [0, ""],
        [0, ""],
        [0, ""],
      ]);
      expect(refreshes).toBe(1);
      expect(rejected).toBe(0);
      expect(new Set(results.map((result) => result.out)).size).toBe(1);
      expect((await readAuthFile({ authFile })).providers["openai-codex"]).toMatchObject({
        refreshToken: "refresh-1",
      });
    } finally {
      server.stop(true);
    }
  }, 30_000);

  test("saves from concurrent processes keep every provider", async () => {
    const authFile = await authPath();
    const script = join(dirname(dirname(authFile)), "save.ts");
    await writeFile(
      script,
      `import { saveApiKey } from ${JSON.stringify(join(import.meta.dir, "auth.ts"))};
await saveApiKey(process.argv[3], "key-" + process.argv[3], { authFile: process.argv[2] });
`,
    );
    const providers = ["anthropic", "openai", "google", "xai-api", "groq", "mistral"];
    const codes = await Promise.all(
      providers.map((provider) => Bun.spawn([process.execPath, script, authFile, provider]).exited),
    );
    expect(codes.every((code) => code === 0)).toBe(true);
    expect(Object.keys((await readAuthFile({ authFile })).providers).sort()).toEqual(
      [...providers].sort(),
    );
  }, 30_000);
});
