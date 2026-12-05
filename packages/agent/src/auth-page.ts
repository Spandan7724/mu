// The browser-facing side of the localhost OAuth callback. Kept apart from the flow in
// auth.ts so the markup stays reviewable as a design surface, and so a second account
// provider only supplies its display name.

export interface AuthPageOptions {
  app: LoginApp;
  provider: string;
  status: "success" | "error";
  heading: string;
  detail: string;
}

const MUTED = "#8a8a8a";
const ERROR = "#f87171";

// The product a login is for: named on the page and to the provider.
export interface LoginApp {
  name: string;
  // Trusted inline markup (e.g. an <svg>) shown above the heading. The page is served off
  // localhost, so it must not fetch anything.
  mark?: string;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function renderAuthPage(options: AuthPageOptions): string {
  const heading = options.status === "success" ? "#fff" : ERROR;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark">
<title>${escapeHtml(options.app.name)} — ${escapeHtml(options.heading.toLowerCase())}</title>
<style>
  :root { color-scheme: dark; }
  html, body { height: 100%; }
  body {
    margin: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    background: #000;
    color: #ededed;
    font-family: ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto,
      "Helvetica Neue", Arial, sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  main {
    padding: 2rem;
    text-align: center;
    animation: rise 420ms cubic-bezier(0.22, 1, 0.36, 1) both;
  }
  .mark > * {
    display: block;
    margin: 0 auto;
  }
  h1 {
    margin: 2.25rem 0 0;
    font-size: 1.5rem;
    font-weight: 600;
    letter-spacing: -0.01em;
    color: ${heading};
  }
  p {
    margin: 0.75rem 0 0;
    font-size: 0.9375rem;
    line-height: 1.5;
    color: ${MUTED};
  }
  @keyframes rise {
    from { opacity: 0; transform: translateY(6px); }
    to { opacity: 1; transform: none; }
  }
  @media (prefers-reduced-motion: reduce) {
    main { animation: none; }
  }
</style>
</head>
<body>
<main>
  ${options.app.mark ? `<div class="mark">${options.app.mark}</div>` : ""}
  <h1>${escapeHtml(options.heading)}</h1>
  <p>${escapeHtml(options.detail)}</p>
</main>
</body>
</html>
`;
}

export function authSuccessPage(app: LoginApp, provider: string): string {
  return renderAuthPage({
    app,
    provider,
    status: "success",
    heading: "Authentication successful",
    detail: `${provider} authentication completed. You can close this window.`,
  });
}

export function authErrorPage(app: LoginApp, provider: string, detail: string): string {
  return renderAuthPage({
    app,
    provider,
    status: "error",
    heading: "Authentication failed",
    detail,
  });
}
