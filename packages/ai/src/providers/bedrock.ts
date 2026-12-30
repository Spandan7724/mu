import { claudeAtLeast, claudeVersion } from "../claude.ts";
import type { LlmApi } from "../types.ts";

const RUNTIME = "https://bedrock-runtime.{region}.amazonaws.com";
const MANTLE = "https://bedrock-mantle.{region}.api.aws";

function answersMessages(id: string): boolean {
  return (
    claudeAtLeast(id, 4, 7) || (claudeVersion(id)?.family === "haiku" && claudeAtLeast(id, 4, 5))
  );
}

// Where each model answers an API mu speaks, from the AWS model cards. Undefined for models
// AWS serves only through Converse and InvokeModel.
export function bedrockRoute(
  id: string,
  catalogUrl?: string,
): { api: LlmApi; baseUrl: string } | undefined {
  if (id.includes("anthropic.claude-")) {
    // Without a region prefix a Claude id works in few regions or none.
    if (id.startsWith("anthropic.") || !answersMessages(id)) return undefined;
    return { api: "anthropic-messages", baseUrl: `${RUNTIME}/anthropic` };
  }
  if (/(?:^|\.)(?:amazon\.(?:nova|titan)|meta\.llama|mistral\.pixtral)/.test(id)) return undefined;

  const mantlePath =
    /bedrock-mantle\.[^/]+(\/.+)$/.exec(catalogUrl ?? "")?.[1] ??
    (/^openai\.gpt-oss-\d+b$/.test(id)
      ? "/v1"
      : /^(?:openai\.gpt-\d|xai\.grok-|google\.gemma-4)/.test(id)
        ? "/openai/v1"
        : undefined);
  if (mantlePath) return { api: "openai-responses", baseUrl: `${MANTLE}${mantlePath}` };
  return {
    api: /\.(?:openai\.gpt-\d|xai\.grok-)/.test(id) ? "openai-responses" : "openai-completions",
    baseUrl: `${RUNTIME}/openai/v1`,
  };
}

export function bedrockBaseUrl(baseUrl: string | undefined): string {
  const region = process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION ?? "us-east-1";
  return (baseUrl ?? `${RUNTIME}/openai/v1`).replace("{region}", region);
}
