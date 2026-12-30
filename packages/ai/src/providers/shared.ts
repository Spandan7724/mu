import { computeCostUsd } from "../cost.ts";
import { AiError, classifyHttpError, isAiError } from "../errors.ts";
import { DEFAULT_STREAM_IDLE_TIMEOUT_MS } from "../sse.ts";
import { AssistantStream } from "../stream.ts";
import type { AssistantMessage, ModelInfo, StreamOpts } from "../types.ts";

export function newAssistantMessage(model: ModelInfo): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    model: `${model.provider}/${model.id}`,
    usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 },
    stopReason: "end",
    timestamp: Date.now(),
  };
}

// OpenCode's gateway reports each request at the model's price, including the peak-hour and
// long-context rates that the catalog's flat pricing leaves out.
function reportedCostUsd(usage: Record<string, unknown> | undefined): number | undefined {
  const cost = (usage?.opencode as { list_cost?: unknown } | null | undefined)?.list_cost;
  return typeof cost === "number" && Number.isFinite(cost) && cost >= 0 ? cost : undefined;
}

export function updateCost(
  model: ModelInfo,
  output: AssistantMessage,
  usage?: Record<string, unknown>,
): void {
  output.usage.costUsd = reportedCostUsd(usage) ?? computeCostUsd(model.pricing, output.usage);
}

// A reply cut short is billed for what it sent, but its final usage never came: counted from
// the text, which leaves out thinking the provider kept to itself.
function countReceived(model: ModelInfo, output: AssistantMessage): void {
  let chars = 0;
  for (const block of output.content) {
    if (block.type === "text") chars += block.text.length;
    else if (block.type === "thinking") chars += block.thinking.length;
    else if (block.type === "toolCall") chars += JSON.stringify(block.arguments).length;
  }
  output.usage.outputTokens = Math.max(output.usage.outputTokens, Math.ceil(chars / 3.5));
  updateCost(model, output);
}

// Runs the provider request in the background, converting a thrown error or an
// abort into a terminal "error" event. `fn` must emit start/deltas/usage onto
// the stream and set output.stopReason before returning.
export function driveStream(
  model: ModelInfo,
  opts: StreamOpts | undefined,
  fn: (stream: AssistantStream, output: AssistantMessage) => Promise<void>,
): AssistantStream {
  const stream = new AssistantStream();
  const output = newAssistantMessage(model);

  (async () => {
    try {
      await fn(stream, output);
      if (opts?.signal?.aborted) throw new Error("Request was aborted");
      if (output.stopReason === "error") {
        throw new AiError("api", output.errorMessage ?? "provider reported an error");
      }
      stream.push({ type: "done", message: output });
    } catch (error) {
      output.stopReason = opts?.signal?.aborted ? "aborted" : "error";
      output.errorMessage = error instanceof Error ? error.message : JSON.stringify(error);
      if (output.stopReason === "error") countReceived(model, output);
      if (output.stopReason === "error" && isAiError(error)) {
        output.errorKind = error.kind;
        if (error.retryAfterMs !== undefined) output.retryAfterMs = error.retryAfterMs;
      }
      stream.push({
        type: "error",
        reason: output.stopReason,
        ...(isAiError(error) ? { errorKind: error.kind } : {}),
        error: output,
      });
    } finally {
      stream.end();
    }
  })();

  return stream;
}

export async function postSse(
  url: string,
  headers: Record<string, string>,
  body: unknown,
  opts?: StreamOpts,
): Promise<Response> {
  const doFetch = opts?.fetch ?? fetch;
  // The provider may accept the request and never begin its reply.
  const idleTimeoutMs = opts?.idleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS;
  const silent = new AbortController();
  const timer = idleTimeoutMs > 0 ? setTimeout(() => silent.abort(), idleTimeoutMs) : undefined;
  const signal = opts?.signal ? AbortSignal.any([opts.signal, silent.signal]) : silent.signal;
  const init = {
    method: "POST",
    headers: { "content-type": "application/json", accept: "text/event-stream", ...headers },
    body: JSON.stringify(body),
    signal,
    // Bun drops a silent request after some minutes of its own accord, whatever limit is set here.
    timeout: false,
  };
  let response: Response;
  let refusal = "";
  try {
    response = await doFetch(url, init);
    // Within the same limit: a server may stall here too, and the status alone says enough.
    if (!response.ok) refusal = await response.text().catch(() => "");
  } catch (error) {
    if (opts?.signal?.aborted) throw error;
    if (silent.signal.aborted) {
      throw new AiError(
        "network",
        `no reply from the provider for ${Math.round(idleTimeoutMs / 1000)}s`,
      );
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new AiError("network", message);
  } finally {
    clearTimeout(timer);
  }
  if (!response.ok) throw classifyHttpError(response.status, refusal, response.headers);
  if (!response.body) throw new AiError("api", "response has no body");
  return response;
}
