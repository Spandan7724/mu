import { describe, expect, test } from "bun:test";
import {
  findPowerShell,
  powerShellCommand,
  powerShellScript,
  resolvePowerShell,
} from "./powershell.ts";
import { runHookCommand } from "./shell-hooks.ts";

// Windows PowerShell's first launch in a job pays a cold CLR load.
const SHELL_TEST_TIMEOUT_MS = 60_000;

const env = {
  Path: 'C:\\Windows\\System32;"C:\\Program Files\\PowerShell\\7";C:\\Windows\\System32\\WindowsPowerShell\\v1.0',
  ProgramFiles: "C:\\Program Files",
  SystemRoot: "C:\\Windows",
};

describe("findPowerShell", () => {
  test("prefers pwsh on PATH", () => {
    const exists = (path: string) =>
      path === "C:\\Program Files\\PowerShell\\7\\pwsh.exe" ||
      path === "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
    expect(findPowerShell(env, exists)).toEqual({
      path: "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
      legacy: false,
    });
  });

  test("finds pwsh in Program Files when it is not on PATH", () => {
    const exists = (path: string) => path === "C:\\Program Files\\PowerShell\\7\\pwsh.exe";
    expect(findPowerShell({ ...env, Path: "C:\\Windows\\System32" }, exists)).toEqual({
      path: "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
      legacy: false,
    });
  });

  test("falls back to Windows PowerShell", () => {
    const bundled = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
    expect(findPowerShell(env, (path) => path === bundled)).toEqual({
      path: bundled,
      legacy: true,
    });
    expect(findPowerShell({ PATH: "" }, () => false)).toEqual({
      path: "powershell.exe",
      legacy: true,
    });
  });
});

describe("powerShellCommand", () => {
  test("runs the wrapped script without profile or execution policy", () => {
    const shell = { path: "pwsh.exe", legacy: false };
    expect(powerShellCommand(shell, "Write-Output ok")).toEqual([
      "pwsh.exe",
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-Command",
      powerShellScript("Write-Output ok"),
    ]);
    expect(powerShellCommand(shell, "x", { interactive: true })).not.toContain("-NonInteractive");
  });

  test("sets UTF-8 output and reports the exit status after the command", () => {
    const script = powerShellScript("git status");
    expect(script.startsWith("try { [Console]::OutputEncoding")).toBe(true);
    expect(script).toContain("catch {}; git status\n;\nif ($?) { exit 0 }");
    expect(script.endsWith("exit 1")).toBe(true);
  });

  test("leaves a trailing line continuation alone", () => {
    expect(powerShellScript("Get-ChildItem `").endsWith("Get-ChildItem `")).toBe(true);
  });
});

const windows = process.platform === "win32";

async function run(command: string): Promise<{ exitCode: number; stdout: string }> {
  const proc = Bun.spawn(powerShellCommand(resolvePowerShell(), command), {
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
    windowsHide: true,
  });
  const stdout = await new Response(proc.stdout).text();
  return { exitCode: await proc.exited, stdout };
}

describe.skipIf(!windows)("PowerShell on Windows", () => {
  test(
    "reports a native command's own exit code",
    async () => {
      expect((await run("cmd /c exit 3")).exitCode).toBe(3);
      expect((await run("cmd /c exit 0")).exitCode).toBe(0);
    },
    SHELL_TEST_TIMEOUT_MS,
  );

  test(
    "a successful native command with redirected stderr exits 0",
    async () => {
      const result = await run('cmd /c "echo warn 1>&2 & exit 0" 2>&1 | Select-Object -Last 1');
      expect(result).toMatchObject({ exitCode: 0 });
      expect(result.stdout).toContain("warn");
    },
    SHELL_TEST_TIMEOUT_MS,
  );

  test(
    "a failing cmdlet exits 1 and an explicit exit keeps its code",
    async () => {
      expect((await run("Get-Item C:\\does-not-exist-mu")).exitCode).toBe(1);
      expect((await run("exit 7")).exitCode).toBe(7);
    },
    SHELL_TEST_TIMEOUT_MS,
  );

  test(
    "an unfinished pipeline is a parse error, not a success",
    async () => {
      expect((await run("Get-ChildItem |")).exitCode).not.toBe(0);
    },
    SHELL_TEST_TIMEOUT_MS,
  );

  test(
    "prints non-ASCII output as UTF-8",
    async () => {
      expect((await run('Write-Output "h\u00e9llo \u2713"')).stdout).toContain("h\u00e9llo \u2713");
    },
    SHELL_TEST_TIMEOUT_MS,
  );

  test(
    "hooks read their input and keep exit code 2",
    async () => {
      const result = await runHookCommand(
        "$payload = [Console]::In.ReadToEnd(); Write-Output $payload; exit 2",
        '{"event":"PreToolUse"}',
        SHELL_TEST_TIMEOUT_MS,
      );
      expect(result).toMatchObject({ exitCode: 2 });
      expect(result.stdout).toContain('{"event":"PreToolUse"}');
    },
    SHELL_TEST_TIMEOUT_MS,
  );

  test(
    "a native hook program receives the input and its exit code",
    async () => {
      const result = await runHookCommand(
        'cmd /c "findstr PreToolUse & exit 2"',
        '{"event":"PreToolUse"}\n',
        SHELL_TEST_TIMEOUT_MS,
      );
      expect(result).toMatchObject({ exitCode: 2 });
      expect(result.stdout).toContain('{"event":"PreToolUse"}');
    },
    SHELL_TEST_TIMEOUT_MS,
  );
});
