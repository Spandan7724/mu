import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { authSuccessPage } from "@mu/sdk";
import { MU_LOGIN_APP, muAuthStore, muMcpCacheDir, muSessionsRoot } from "./identity.ts";

describe("mu's identity for the layers", () => {
  test("mu keeps its folder under the home directory", () => {
    expect(muAuthStore("/h")).toEqual({
      authFile: join("/h", ".mu", "auth.json"),
      app: MU_LOGIN_APP,
    });
    expect(muSessionsRoot("/h")).toBe(join("/h", ".mu", "sessions"));
    expect(muMcpCacheDir("/h")).toBe(join("/h", ".mu", "mcp", "catalog"));
  });

  test("the login page carries mu's name and wordmark in its accent", () => {
    const page = authSuccessPage(MU_LOGIN_APP, "OpenAI");
    expect(page).toContain("<title>mu — authentication successful</title>");
    expect(page).toContain('aria-label="mu"');
    expect(page).toContain('fill="#B1F9DF"');
    expect(page).toContain('shape-rendering="crispEdges"');
    expect(page.match(/<rect /g)).toHaveLength(7);
  });
});
