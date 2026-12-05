import { homedir } from "node:os";
import { join } from "node:path";

// What mu passes to the layers, which carry no product identity of their own.
export const MU_NAME = "mu";
export const MU_FOLDER = ".mu";

export function muHome(home = homedir()): string {
  return join(home, MU_FOLDER);
}

export function muAuthFile(home?: string): string {
  return join(muHome(home), "auth.json");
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
