import { homedir } from "node:os";
import { join } from "node:path";
import type { AuthStoreOptions, LoginApp } from "@mu-agent/agent";
import { type ColorDepth, detectColorDepth } from "@mu-agent/tui";

// What mu passes to the layers, which carry no product identity of their own.
export const MU_NAME = "mu";
export const MU_FOLDER = ".mu";

export function muHome(home = homedir()): string {
  return join(home, MU_FOLDER);
}

export function muAuthFile(home?: string): string {
  return join(muHome(home), "auth.json");
}

// "mu" on a 10x5 pixel grid in mu's accent, drawn as runs. A bitmap keeps the mark
// self-contained: the login page is served off localhost, so no font can be fetched.
const WORDMARK_PIXELS = [
  [0, 0, 5, 1],
  [0, 1, 1, 4],
  [2, 1, 1, 4],
  [4, 1, 1, 4],
  [6, 0, 1, 5],
  [9, 0, 1, 5],
  [7, 4, 2, 1],
];

export const MU_LOGIN_APP: LoginApp = {
  name: MU_NAME,
  mark: `<svg viewBox="0 0 10 5" width="90" height="45" fill="#B1F9DF" shape-rendering="crispEdges" role="img" aria-label="mu">${WORDMARK_PIXELS.map(([x, y, w, h]) => `<rect x="${x}" y="${y}" width="${w}" height="${h}"/>`).join("")}</svg>`,
};

// Where mu keeps logins, and the name it signs requests with.
export function muAuthStore(home?: string): AuthStoreOptions & { app: LoginApp } {
  return { authFile: muAuthFile(home), app: MU_LOGIN_APP };
}

export function muSessionsRoot(home?: string): string {
  return join(muHome(home), "sessions");
}

export function muMcpCacheDir(home?: string): string {
  return join(muHome(home), "mcp", "catalog");
}

export const MU_SYSTEM_PROMPT =
  "You are mu, a capable and direct assistant. Use the tools available to you to complete the user's task. Be concise: answer what was asked without padding. When a task is done, say so plainly.";
export const MU_SUBAGENTS_HEADING = "Subagents — ask mu in plain language:";
export const MU_MCP_SETUP_HINT =
  "Add them under mcpServers in ~/.mu/config.json or .mu/config.json; servers configured for Claude Code, Codex, Cursor, opencode, Gemini and VS Code are picked up automatically.";
export const MU_TRANSCRIPT = { title: "Mu chat transcript", assistantLabel: "Mu" } as const;
export const MU_FATAL_LABEL = "mu crashed";

// MU_FORCE_COLOR overrides colour detection (NO_COLOR still wins).
export function muColorDepth(env: Record<string, string | undefined> = process.env): ColorDepth {
  return detectColorDepth(env, process.platform, (env.MU_FORCE_COLOR || undefined) as ColorDepth);
}

// MU_BACKGROUND: light, dark or #rrggbb, for terminals that answer wrongly or not at all.
export function muBackgroundOverride(env: Record<string, string | undefined> = process.env) {
  return env.MU_BACKGROUND;
}
