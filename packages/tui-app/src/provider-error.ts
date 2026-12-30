export function providerErrorText(raw: string): string {
  if (/^(ECONNRESET:|The socket connection was closed unexpectedly)/i.test(raw)) {
    return "Connection lost";
  }
  if (!raw.trimStart().startsWith("{")) return raw;
  try {
    const payload = JSON.parse(raw);
    const error = payload.error ?? payload;
    if (error.type === "usage_limit_reached" || error.code === "usage_limit_reached") {
      const seconds = error.resets_in_seconds;
      return typeof seconds === "number" && seconds > 0 && Number.isFinite(seconds)
        ? `Usage limit reached. Try again in about ${Math.ceil(seconds / 60)} min.`
        : "Usage limit reached. Try again later.";
    }
    const details: unknown[] = Array.isArray(error.details) ? error.details : [];
    const info = details.find(
      (detail) => (detail as { reason?: unknown } | null)?.reason === "GoUsageLimitError",
    ) as { metadata?: { limitName?: unknown } } | undefined;
    if (error.type === "GoUsageLimitError" || info) {
      const name = (info ?? payload).metadata?.limitName;
      const limit = typeof name === "string" && name ? `${name} limit` : "usage limit";
      return `OpenCode Go ${limit} reached. Switch to a free model, or turn on "Use balance" in the OpenCode Console.`;
    }
    const message = typeof error === "string" ? error : error.message;
    if (typeof message === "string" && message.trim()) return message.trim();
  } catch {}
  return "Provider request failed";
}
