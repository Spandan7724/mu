import type { ParsedArgs, TuiMode } from "./args.ts";

export function reloadArgs(
  args: ParsedArgs,
  current: {
    sessionId: string;
    model: string;
    thinking: string | undefined;
    permissionMode: string | undefined;
    tuiMode: TuiMode;
  },
): string[] {
  const argv = [
    "--resume",
    current.sessionId,
    "--model",
    current.model,
    "--tui-mode",
    current.tuiMode,
  ];
  if (current.thinking) argv.push("--thinking", current.thinking);
  if (current.permissionMode) argv.push("--permission-mode", current.permissionMode);
  else if (args.allowAll) argv.push("--allow-all");
  if (args.profile) argv.push("--profile", args.profile);
  if (args.browserProfile) argv.push("--browser-profile", args.browserProfile);
  if (args.cdpUrl) argv.push("--cdp", args.cdpUrl);
  if (args.headless) argv.push("--headless");
  if (args.safeMode) argv.push("--safe-mode");
  if (args.noInstructions) argv.push("--no-instructions");
  if (args.noCheckpoints) argv.push("--no-checkpoints");
  if (args.systemPromptFile) argv.push("--system-prompt", args.systemPromptFile);
  if (args.appendSystemPromptFile) argv.push("--append-system-prompt", args.appendSystemPromptFile);
  if (args.maxTurns !== undefined) argv.push("--max-turns", String(args.maxTurns));
  if (args.maxCostUsd !== undefined) argv.push("--max-cost", String(args.maxCostUsd));
  for (const dir of args.addDirs) argv.push("--add-dir", dir);
  return argv;
}
