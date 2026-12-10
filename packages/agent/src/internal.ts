// Unstable: what mu's own packages need beyond the public API. Anything here may change or
// go away in any release; depend on the package's main entry instead.
export { MODEL_DEFAULT_THINKING, providerConfig, thinkingEffort } from "@mu-agent/ai/internal";
export type { AuthPageOptions } from "./auth-page.ts";
export { authErrorPage, authSuccessPage, renderAuthPage } from "./auth-page.ts";
export type { BudgetBreach } from "./budget.ts";
export { checkBudget, totalTokens } from "./budget.ts";
export { usageDelta } from "./cost-report.ts";
export type { AtomicWriteOptions, FileLockOptions } from "./file-lock.ts";
export { updateFile, withFileLock, writeFileAtomic } from "./file-lock.ts";
export type { ImageCheck, ImageInfo } from "./images.ts";
export {
  formatBytes,
  hasImageExtension,
  imageMarker,
  jpegOrientation,
  MAX_IMAGE_BASE64,
  MAX_IMAGE_SIDE,
  MAX_SOURCE_IMAGE_BYTES,
  prepareImage,
  sniffImage,
} from "./images.ts";
export { parseFrontmatter, substituteArguments } from "./markdown-commands.ts";
export { MCP_CONTEXT_TYPE } from "./mcp.ts";
export type { CatalogTool, ServerCatalog } from "./mcp-catalog.ts";
export { describeText, openText, signature, validateArgs } from "./mcp-catalog.ts";
export { updateUserServerEntry } from "./mcp-config.ts";
export type { PowerShell } from "./powershell.ts";
export {
  findPowerShell,
  powerShellCommand,
  powerShellName,
  powerShellScript,
  resolvePowerShell,
} from "./powershell.ts";
export {
  applySkillState,
  defaultSkillState,
  describeSkillCatalog,
  SKILLS_CONTEXT_TYPE,
  skillListing,
} from "./skills.ts";
export {
  STRUCTURED_OUTPUT_TOOL,
  structuredOutputPrompt,
  structuredOutputTool,
} from "./structured-output.ts";
export type { SubagentRoutesStyle } from "./subagents.ts";
export { formatSubagentRoutes, subagentRoleHelp, subagentThinking } from "./subagents.ts";
