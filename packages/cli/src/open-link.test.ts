import { describe, expect, test } from "bun:test";
import { linkCommand } from "./open-link.ts";

describe("linkCommand", () => {
  test("opens web addresses and files with the platform's handler", () => {
    expect(linkCommand("https://example.com/a?b=1&c=2", "linux")).toEqual([
      "xdg-open",
      "https://example.com/a?b=1&c=2",
    ]);
    expect(linkCommand("http://example.com", "darwin")).toEqual(["open", "http://example.com/"]);
    expect(linkCommand("file:///tmp/out.txt", "win32")).toEqual([
      "rundll32",
      "url.dll,FileProtocolHandler",
      "file:///tmp/out.txt",
    ]);
  });

  test("refuses other schemes and text that is not an address", () => {
    expect(linkCommand("javascript:alert(1)", "linux")).toBeUndefined();
    expect(linkCommand("vscode://run", "darwin")).toBeUndefined();
    expect(linkCommand("not a url", "linux")).toBeUndefined();
  });
});
