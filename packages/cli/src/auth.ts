import { type AgentOptions, type Credential, createCredentialResolver } from "@mu-agent/agent";
import { AiError, providerEnvVars, providerHasCredentials } from "@mu-agent/ai";
import { muAuthStore } from "./identity.ts";

// The ai layer's own message cannot name /login, so mu reports missing
// credentials itself before the provider gets that far.
export function muCredentialResolver(
  stored: (provider: string) => Promise<Credential | undefined> = createCredentialResolver(
    muAuthStore(),
  ),
  env: Record<string, string | undefined> = process.env,
): (provider: string) => Promise<Credential | undefined> {
  return async (provider) => {
    const credential = await stored(provider);
    if (credential || providerHasCredentials(provider, env)) return credential;
    const variables = providerEnvVars(provider);
    const setup =
      variables.length > 0 ? `set ${variables.join(" or ")} or run /login` : "run /login";
    throw new AiError("auth", `No credentials for provider "${provider}" (${setup})`);
  };
}

export function withStoredCredentials(options: AgentOptions): AgentOptions {
  if (options.getCredentials || options.apiKey) return options;
  return { ...options, getCredentials: muCredentialResolver() };
}
