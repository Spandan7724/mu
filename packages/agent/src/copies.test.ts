import { describe, expect, spyOn, test } from "bun:test";
import pkg from "../package.json";
import { recordCopy } from "./copies.ts";
import { VERSION } from "./index.ts";

describe("@mu-agent/agent loaded twice", () => {
  test("the version it records is the package's", () => {
    expect(VERSION).toBe(pkg.version);
  });

  test("a second copy warns once, naming both versions and the fix", () => {
    const name = `@mu-agent/test-${Math.random()}`;
    const warnings: string[] = [];
    const warn = (message: string) => void warnings.push(message);
    recordCopy(name, "1.0.0", warn);
    expect(warnings).toEqual([]);
    recordCopy(name, "1.1.0", warn);
    recordCopy(name, "1.2.0", warn);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(`${name} is loaded twice in this process (1.0.0 and 1.1.0)`);
    expect(warnings[0]).toContain("Keep every @mu-agent/* package on one version");
    expect(warnings[0]).toContain("npm dedupe");
  });

  test("importing another copy of the package prints the warning", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const path = `./index.ts?copy=${Math.random()}`;
      await import(path);
      expect(warn.mock.calls.map((call) => String(call[0]))).toContainEqual(
        expect.stringContaining("@mu-agent/agent is loaded twice in this process"),
      );
    } finally {
      warn.mockRestore();
    }
  });
});
