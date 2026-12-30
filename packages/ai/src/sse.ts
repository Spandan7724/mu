import { AiError } from "./errors.ts";

export interface SseEvent {
  event: string | null;
  data: string;
}

interface SseState {
  event: string | null;
  data: string[];
}

function flush(state: SseState): SseEvent | null {
  if (!state.event && state.data.length === 0) return null;
  const event: SseEvent = { event: state.event, data: state.data.join("\n") };
  state.event = null;
  state.data = [];
  return event;
}

function decodeLine(line: string, state: SseState): SseEvent | null {
  if (line === "") return flush(state);
  if (line.startsWith(":")) return null;
  const i = line.indexOf(":");
  const field = i === -1 ? line : line.slice(0, i);
  let value = i === -1 ? "" : line.slice(i + 1);
  if (value.startsWith(" ")) value = value.slice(1);
  if (field === "event") state.event = value;
  else if (field === "data") state.data.push(value);
  return null;
}

// A stream silent this long is treated as dropped. Remote providers send
// keepalives well inside it; 0 disables the limit (local servers may stay quiet
// through long prompt processing).
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 300_000;

async function within<T>(read: Promise<T>, idleTimeoutMs: number): Promise<T> {
  if (idleTimeoutMs <= 0) return read;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const idle = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(
        new AiError(
          "network",
          `stream stalled: no data from the provider for ${Math.round(idleTimeoutMs / 1000)}s`,
        ),
      );
    }, idleTimeoutMs);
  });
  try {
    return await Promise.race([read, idle]);
  } finally {
    clearTimeout(timer);
  }
}

export async function* iterateSse(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
  idleTimeoutMs = DEFAULT_STREAM_IDLE_TIMEOUT_MS,
  replyTimeoutMs = 0,
): AsyncGenerator<SseEvent> {
  const reader = body.getReader();
  const began = Date.now();
  const decoder = new TextDecoder();
  const state: SseState = { event: null, data: [] };
  let buffer = "";
  // A chunk ending in \r leaves its line ending undecided; a leading \n in the
  // next chunk completes that CRLF rather than starting an empty line.
  let skipLf = false;
  let overdue = false;

  const drain = function* (): Generator<SseEvent> {
    if (skipLf && buffer.length > 0) {
      if (buffer[0] === "\n") buffer = buffer.slice(1);
      skipLf = false;
    }
    let idx = buffer.search(/[\r\n]/);
    while (idx !== -1) {
      const line = buffer.slice(0, idx);
      let next = idx + 1;
      if (buffer[idx] === "\r") {
        if (next === buffer.length) skipLf = true;
        else if (buffer[next] === "\n") next += 1;
      }
      buffer = buffer.slice(next);
      const event = decodeLine(line, state);
      if (event) yield event;
      idx = buffer.search(/[\r\n]/);
    }
  };

  try {
    while (true) {
      if (signal?.aborted) throw new Error("Request was aborted");
      let chunk: Awaited<ReturnType<typeof reader.read>>;
      try {
        chunk = await within(reader.read(), idleTimeoutMs);
        // A model can fall into repeating itself: never silent, never done. The chunk that
        // crosses the limit may be the reply's last, so only one after it is too many.
        if (overdue && !chunk.done) {
          throw new AiError(
            "network",
            `runaway reply: still going after ${Math.round(replyTimeoutMs / 1000)}s`,
          );
        }
      } catch (error) {
        await reader.cancel().catch(() => {});
        throw error;
      }
      const { value, done } = chunk;
      if (done) break;
      overdue = replyTimeoutMs > 0 && Date.now() - began > replyTimeoutMs;
      buffer += decoder.decode(value, { stream: true });
      yield* drain();
    }
    buffer += decoder.decode();
    yield* drain();
    if (buffer.length > 0) {
      const event = decodeLine(buffer, state);
      if (event) yield event;
    }
    const trailing = flush(state);
    if (trailing) yield trailing;
  } finally {
    reader.releaseLock();
  }
}
