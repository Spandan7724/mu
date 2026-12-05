import {
  type BrowserProfile,
  type BrowserProfileOptions,
  browserProfile,
} from "@mu/profile-browser";
import {
  type CodingProfile,
  type CodingProfileOptions,
  codingProfile,
  type OutputLocation,
} from "@mu/profile-coding";
import {
  Agent,
  type AgentOptions,
  defaultModelRef,
  ExtensionHost,
  optionsFromProfile,
  type Profile,
  subagentsExtension,
} from "@mu-agent/agent";

import { MU_SUBAGENTS_HEADING, MU_SYSTEM_PROMPT } from "./identity.ts";
import { sessionOutputFolder } from "./session-output.ts";

export * from "@mu-agent/agent";
export { browserProfile, codingProfile };
export type {
  BrowserProfile,
  BrowserProfileOptions,
  CodingProfile,
  CodingProfileOptions,
  OutputLocation,
};

export type CreateAgentOptions = AgentOptions &
  (
    | { profile?: "coding" | Profile; profileOptions?: CodingProfileOptions }
    | { profile: "browser"; profileOptions?: BrowserProfileOptions }
  );

async function builtInProfile(
  options: CreateAgentOptions,
  outputFolder: () => OutputLocation | undefined,
): Promise<Profile | undefined> {
  if (options.profile === "browser") return browserProfile(options.profileOptions);
  if (options.profile === "coding")
    return codingProfile({ outputFolder, ...options.profileOptions });
  return options.profile;
}

function modelRefFor(options: AgentOptions): string {
  if (typeof options.model === "string") return options.model;
  if (options.model) return `${options.model.provider}/${options.model.id}`;
  return defaultModelRef();
}

export async function createAgent(options: CreateAgentOptions = {}): Promise<Agent> {
  const { profile: _profile, profileOptions: _profileOptions, ...agentOptions } = options;
  let outputFolder: (() => OutputLocation | undefined) | undefined;
  const resolvedProfile = await builtInProfile(options, () => outputFolder?.());
  const resolved = resolvedProfile
    ? await optionsFromProfile(resolvedProfile, modelRefFor(agentOptions), agentOptions)
    : agentOptions;
  const extensions = resolved.extensions ?? new ExtensionHost();
  const agent = new Agent({
    ...resolved,
    promptFor: resolved.promptFor ?? (() => [{ text: MU_SYSTEM_PROMPT }]),
    extensions,
  });
  outputFolder = sessionOutputFolder(agent);
  const restrictiveMode = resolvedProfile?.permissionModes?.find(
    (mode) => mode.tone === "restrictive",
  );
  const existingTools = [
    ...(resolved.tools?.map((candidate) => candidate.name) ?? []),
    ...extensions.tools.keys(),
  ];
  await extensions.register(
    subagentsExtension({
      parent: () => agent,
      routesHeading: MU_SUBAGENTS_HEADING,
      ...(resolvedProfile?.subagents?.taskSession
        ? { taskSession: resolvedProfile.subagents.taskSession }
        : {}),
      ...(resolvedProfile?.name === "coding" && resolvedProfile.subagents
        ? { coding: resolvedProfile.subagents }
        : {}),
      inspectionPermissions: [...(resolved.permissions ?? []), ...(restrictiveMode?.rules ?? [])],
      excludeTools: existingTools,
    }),
  );
  return agent;
}
