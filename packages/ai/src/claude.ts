// Accepts gateway names (anthropic/claude-…, us.anthropic.claude-…) and does not read a
// snapshot date as a minor version.
export function claudeVersion(
  id: string,
): { family: string; major: number; minor: number } | undefined {
  const match = /(?:^|[./])claude-([a-z]+)-(\d+)(?:[.-](\d{1,2}))?(?:$|[-:@])/.exec(id);
  if (!match?.[1]) return undefined;
  return { family: match[1], major: Number(match[2]), minor: Number(match[3] ?? 0) };
}

export function claudeAtLeast(id: string, major: number, minor: number): boolean {
  const version = claudeVersion(id);
  return (
    version !== undefined &&
    (version.major > major || (version.major === major && version.minor >= minor))
  );
}

export function isClaude(ref: string): boolean {
  return /(?:^|[/.])claude-/.test(ref);
}
