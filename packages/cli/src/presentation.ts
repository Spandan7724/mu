import { commandReads, editPreviewProbe } from "@mu/profile-coding";
import {
  browserRenderers,
  codingRenderers,
  mcpRenderers,
  RendererRegistry,
  subagentRenderers,
  type ToolRendererFn,
} from "@mu/tui-app";
import type { Profile, ToolRenderer } from "@mu-agent/agent";

type PresentationProfile = Pick<Profile, "name" | "renderers">;

export function registerDeclaredRenderers(
  registry: RendererRegistry,
  renderers: Iterable<readonly [string, ToolRenderer]>,
): void {
  for (const [name, renderer] of renderers) {
    const adapter: ToolRendererFn = (info) =>
      renderer.render({
        toolName: info.toolName,
        args: info.args,
        ...(info.result
          ? {
              result: {
                content: info.result.content,
                ...(info.result.details !== undefined ? { details: info.result.details } : {}),
                ...(info.result.isError ? { isError: true } : {}),
              },
            }
          : {}),
      });
    registry.register(name, adapter);
  }
}

// `root` is the directory coding tools resolve paths against; with it, running
// edit rows can count lines against the files they change.
export function createRendererRegistry(
  profile: PresentationProfile | undefined,
  extensionRenderers: Iterable<readonly [string, ToolRenderer]> = [],
  root?: string,
): RendererRegistry {
  const registry = new RendererRegistry();
  registry.registerAll(subagentRenderers);
  registry.registerAll(mcpRenderers);
  if (profile?.name === "coding") {
    registry.registerAll(codingRenderers);
    registry.setCommandReader(commandReads);
    if (root) registry.setFileProbe(editPreviewProbe(root));
  }
  if (profile?.name === "browser") registry.registerAll(browserRenderers);
  registerDeclaredRenderers(registry, Object.entries(profile?.renderers ?? {}));
  registerDeclaredRenderers(registry, extensionRenderers);
  return registry;
}

// Says which agent the session is before the first prompt; coding keeps the
// generic line.
export function profileTagline(
  profile: Pick<Profile, "name"> | undefined,
  environment: Record<string, string> = {},
): string | undefined {
  if (profile?.name !== "browser") return undefined;
  const parts = ["browser agent"];
  if (environment.browser && !environment.browser.startsWith("unavailable"))
    parts.push(environment.browser.replace(/\s+[\d.]+$/, ""));
  parts.push(
    environment.connection?.startsWith("cdp")
      ? environment.connection.replace(/^cdp endpoint/, "cdp")
      : `profile ${environment.browserProfile ?? "default"}`,
  );
  if (environment.headless === "true") parts.push("headless");
  return parts.join(" · ");
}
