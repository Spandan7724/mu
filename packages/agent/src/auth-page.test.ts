import { describe, expect, test } from "bun:test";
import { authErrorPage, authSuccessPage } from "./auth-page.ts";

const app = { name: "notes", mark: '<svg aria-label="notes"></svg>' };

describe("auth callback page", () => {
  test("names the provider in the success copy", () => {
    const page = authSuccessPage(app, "OpenAI");
    expect(page).toContain("Authentication successful");
    expect(page).toContain("OpenAI authentication completed. You can close this window.");
    expect(page).toContain("background: #000");
  });

  test("names the caller's product and shows its mark", () => {
    const page = authSuccessPage(app, "OpenAI");
    expect(page).toContain("<title>notes — authentication successful</title>");
    expect(page).toContain('<div class="mark"><svg aria-label="notes"></svg></div>');
    expect(page).not.toMatch(/\bmu\b/);
    expect(page).toContain("color: #8a8a8a");
  });

  test("without a mark the page has none", () => {
    expect(authSuccessPage({ name: "notes" }, "OpenAI")).not.toContain('class="mark"');
  });

  test("marks failures in the heading", () => {
    const page = authErrorPage(app, "OpenAI", "Return to notes and try again.");
    expect(page).toContain("Authentication failed");
    expect(page).toContain("color: #f87171");
  });

  test("escapes provider-supplied copy and the product name", () => {
    expect(authErrorPage(app, "OpenAI", '<script>"x"</script>')).toContain(
      "&lt;script&gt;&quot;x&quot;&lt;/script&gt;",
    );
    expect(authSuccessPage({ name: "<b>" }, "OpenAI")).toContain("<title>&lt;b&gt; —");
  });
});
