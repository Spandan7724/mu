import { type AgentOptions, createCredentialResolver } from "@mu/sdk";

export function withStoredCredentials(options: AgentOptions): AgentOptions {
  if (options.getCredentials || options.apiKey) return options;
  return { ...options, getCredentials: createCredentialResolver() };
}
