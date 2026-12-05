// Two copies of a layer in one process share no classes or registries, which breaks
// silently (a model registered in one copy is unknown to the other). Each copy records
// itself under a process-wide key; a second copy warns once.
interface LoadedCopy {
  version: string;
  warned?: boolean;
}

export function recordCopy(
  name: string,
  version: string,
  warn: (message: string) => void = (message) => console.warn(message),
): void {
  const store = globalThis as unknown as Record<symbol, LoadedCopy | undefined>;
  const key = Symbol.for(name);
  const first = store[key];
  if (!first) {
    store[key] = { version };
    return;
  }
  if (first.warned) return;
  first.warned = true;
  warn(
    `${name} is loaded twice in this process (${first.version} and ${version}), so the copies share no classes or registries. Keep every @mu-agent/* package on one version, or run \`npm dedupe\`.`,
  );
}
