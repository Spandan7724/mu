import { describe, expect, test } from "bun:test";
import { styleText } from "./style.ts";

describe("mu style roles", () => {
  test("the session resume label degrades to dim and then to plain text", () => {
    expect(styleText("resume", { resumeHint: true }, "ansi16")).toContain("[2m");
    expect(styleText("resume", { resumeHint: true }, "none")).toBe("resume");
  });
});
