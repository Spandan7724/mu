import type { ModelInfo, ProviderModelDiscoveryOptions } from "../types.ts";

export async function discoverGitHubCopilotModels(
  options: ProviderModelDiscoveryOptions,
): Promise<ModelInfo[] | undefined> {
  const credential = await options.getCredentials?.();
  if (!credential || credential.type !== "oauth" || credential.availableModelIds === undefined) {
    return undefined;
  }
  const available = new Set(credential.availableModelIds);
  const known = (await options.catalogModels?.()) ?? options.currentModels;
  return known.filter((model) => model.provider === "github-copilot" && available.has(model.id));
}
