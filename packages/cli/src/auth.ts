import { type AgentOptions, createCredentialResolver } from "@mu-agent/agent";
import { muAuthStore } from "./identity.ts";

export function withStoredCredentials(options: AgentOptions): AgentOptions {
  if (options.getCredentials || options.apiKey) return options;
  return { ...options, getCredentials: createCredentialResolver(muAuthStore()) };
}
