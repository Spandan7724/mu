// Opens a link from the fullscreen view with the system's handler. Only web addresses and
// local files: any other scheme could start an arbitrary registered program.
export function linkCommand(url: string, platform: NodeJS.Platform): string[] | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  if (!["http:", "https:", "file:"].includes(parsed.protocol)) return undefined;
  const href = parsed.href;
  if (platform === "darwin") return ["open", href];
  // Not `cmd /c start`: cmd would read `&` in the address as a second command.
  if (platform === "win32") return ["rundll32", "url.dll,FileProtocolHandler", href];
  return ["xdg-open", href];
}

export function openLink(url: string): boolean {
  const command = linkCommand(url, process.platform);
  if (!command) return false;
  try {
    Bun.spawn(command, { stdin: "ignore", stdout: "ignore", stderr: "ignore" }).unref();
    return true;
  } catch {
    return false;
  }
}
