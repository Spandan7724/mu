import { existsSync } from "node:fs";
import { win32 } from "node:path";

export interface PowerShell {
  path: string;
  // Windows PowerShell 5.1 (`powershell.exe`) rather than PowerShell 7 (`pwsh.exe`).
  legacy: boolean;
}

type Env = Record<string, string | undefined>;

function envValue(env: Env, name: string): string | undefined {
  const key = Object.keys(env).find((candidate) => candidate.toUpperCase() === name);
  return key === undefined ? undefined : env[key];
}

function onPath(env: Env, file: string, exists: (path: string) => boolean): string | undefined {
  for (const entry of (envValue(env, "PATH") ?? "").split(win32.delimiter)) {
    const dir = entry.trim().replace(/^"(.*)"$/, "$1");
    if (!dir) continue;
    const candidate = win32.join(dir, file);
    if (exists(candidate)) return candidate;
  }
  return undefined;
}

// PowerShell 7 first: Windows PowerShell 5.1 has no `&&`/`||` and mangles
// redirected native stderr, and models write both constantly.
export function findPowerShell(
  env: Env = process.env,
  exists: (path: string) => boolean = existsSync,
): PowerShell {
  const programFiles = envValue(env, "PROGRAMFILES");
  const pwsh =
    onPath(env, "pwsh.exe", exists) ??
    [programFiles && win32.join(programFiles, "PowerShell", "7", "pwsh.exe")].find(
      (path): path is string => !!path && exists(path),
    );
  if (pwsh) return { path: pwsh, legacy: false };
  const systemRoot = envValue(env, "SYSTEMROOT");
  const bundled =
    systemRoot && win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const legacy =
    onPath(env, "powershell.exe", exists) ??
    (bundled && exists(bundled) ? bundled : "powershell.exe");
  return { path: legacy, legacy: true };
}

let resolved: PowerShell | undefined;

export function resolvePowerShell(): PowerShell {
  resolved ??= findPowerShell();
  return resolved;
}

// Same line as the command, so PowerShell's error positions match what the model wrote.
const UTF8_OUTPUT = "try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}; ";

// `-Command` exits 0 or 1 from the last statement's `$?`, losing a native
// command's own exit code, and 5.1 also fails a successful native command whose
// stderr was redirected (`git push 2>&1 | Select-Object -Last 3`). The lone `;`
// keeps an unfinished last statement such as `Get-ChildItem |` a parse error
// instead of letting it continue into this suffix.
const EXIT_STATUS = [
  "",
  ";",
  "if ($?) { exit 0 }",
  "if ($LASTEXITCODE) { exit $LASTEXITCODE }",
  `if ("$($Error[0].FullyQualifiedErrorId)" -like "NativeCommandError*") { exit 0 }`,
  "exit 1",
].join("\n");

export function powerShellScript(command: string): string {
  // A trailing backtick would continue the command's last line into the suffix.
  return `${UTF8_OUTPUT}${command}${command.trimEnd().endsWith("`") ? "" : EXIT_STATUS}`;
}

export function powerShellCommand(
  shell: PowerShell,
  command: string,
  options: { interactive?: boolean } = {},
): string[] {
  return [
    shell.path,
    "-NoLogo",
    "-NoProfile",
    ...(options.interactive ? [] : ["-NonInteractive"]),
    "-ExecutionPolicy",
    "Bypass",
    "-Command",
    powerShellScript(command),
  ];
}

export function powerShellName(shell: PowerShell): string {
  return shell.legacy ? "Windows PowerShell 5.1 (powershell.exe)" : "PowerShell 7 (pwsh)";
}
