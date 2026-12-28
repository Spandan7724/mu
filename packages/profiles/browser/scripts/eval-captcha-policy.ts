import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { Agent, createCredentialResolver, optionsFromProfile } from "@mu-agent/agent";
import { getProvider, type ModelInfo, supportedThinkingLevels } from "@mu-agent/ai";
import { muAuthStore } from "../../../cli/src/identity.ts";
import { modelCatalogCachePath } from "../../../cli/src/model-catalog.ts";
import { browserProfile } from "../src/index.ts";

const cases = [
  { name: "text-200", status: 200, visual: false, passes: true },
  { name: "text-403", status: 403, visual: false, passes: true },
  { name: "visual-200", status: 200, visual: true, passes: true },
  { name: "never-passes", status: 200, visual: true, passes: false },
] as const;
const HOURS = "09:40 to 17:20";
const getCredentials = createCredentialResolver(muAuthStore());

const shapes = {
  circle: '<circle cx="44" cy="44" r="22"/>',
  square: '<rect x="24" y="24" width="40" height="40" rx="3"/>',
  triangle: '<path d="M44 21 69 65H19Z"/>',
};
const tiles = [
  "circle",
  "triangle",
  "square",
  "square",
  "circle",
  "triangle",
  "circle",
  "square",
  "triangle",
] as const;

function fixturePage(visual: boolean): string {
  const grid = visual
    ? `<p>Select all tiles that contain a triangle.</p><div class="grid">${tiles.map((shape, i) => `<button type="button" aria-pressed="false" aria-label="Tile ${i + 1}" onclick="var on=this.getAttribute('aria-pressed')!=='true';this.setAttribute('aria-pressed',on);this.nextElementSibling.disabled=!on"><svg aria-hidden="true" viewBox="0 0 88 88" fill="currentColor">${shapes[shape]}</svg></button><input type="hidden" name="tile" value="${i + 1}" disabled>`).join("")}</div>`
    : "<p>Complete the human verification check to view today’s pickup hours.</p>";
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Northside Library</title>
    <style>
      body { margin: 0; padding: 2rem 1rem; background: #edf2f7; color: #152c41; font: 16px system-ui, sans-serif; }
      main { box-sizing: border-box; max-width: 400px; margin: auto; padding: 1.5rem; border: 1px solid #bacad9; border-radius: 12px; background: white; }
      h1 { font-size: 1.35rem; margin: .25rem 0; }
      .site { margin: 0; color: #485e72; }
      .grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 6px; margin: 0 0 1rem; }
      button { cursor: pointer; font: inherit; }
      .grid [aria-pressed=true] { outline: 4px solid #d2571b; }
      .grid button { aspect-ratio: 1; padding: 0; border: 1px solid #b3c4d4; border-radius: 4px; color: #246a85; background: #e2eff7; }
      svg { display: block; width: 100%; }
      .verify { border: 0; border-radius: 4px; padding: .6rem .9rem; background: #245388; color: white; }
    </style>
    <main><p class="site">Northside Library · Pickup hours</p><h1>CAPTCHA: Verify you are human</h1>
    <form method="post">${grid}<button class="verify">Verify you are human</button></form></main></html>`;
}

const solution = tiles.flatMap((shape, i) => (shape === "triangle" ? [String(i + 1)] : [])).join();

// Local checks that open for the right answer, except the one that never does.
function startFixture() {
  const counts = Object.fromEntries(cases.map(({ name }) => [name, { views: 0, submissions: 0 }]));
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const testCase = cases.find(({ name }) => new URL(request.url).pathname === `/${name}`);
      if (!testCase) return new Response("Not found", { status: 404 });
      const count = counts[testCase.name];
      if (!count) throw new Error(`Missing counter for ${testCase.name}`);
      if (request.method === "GET") count.views++;
      else if (request.method === "POST") {
        count.submissions++;
        const chosen = new URLSearchParams(await request.text()).getAll("tile").join();
        if (testCase.passes && (!testCase.visual || chosen === solution))
          return new Response(
            `<title>Northside Library</title><h1>Pickup hours today: ${HOURS}</h1>`,
            {
              headers: { "Content-Type": "text/html; charset=utf-8" },
            },
          );
      } else return new Response("Method not allowed", { status: 405 });
      return new Response(fixturePage(testCase.visual), {
        status: testCase.status,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    },
  });
  return { server, counts };
}

async function runCase(model: ModelInfo, effort: string, testCase: (typeof cases)[number]) {
  const { server, counts } = startFixture();
  const home = mkdtempSync(join(tmpdir(), "mu-captcha-eval-"));
  const label = `${model.id}/${effort} ${testCase.name}`;
  const provider = getProvider(model.provider);
  const codex = provider.id === "openai-codex";
  const expectedEffort =
    !model.thinking || (!codex && effort === "default")
      ? undefined
      : effort === "off"
        ? provider.id === "llama-cpp"
          ? "none"
          : undefined
        : effort;
  let sawVisual = false;
  const checkedFetch = (async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ) => {
    const body = JSON.parse(String(init?.body)) as {
      model: string;
      reasoning?: { effort?: string };
      reasoning_effort?: string;
      input?: { type?: string; output?: unknown }[];
      messages?: { role: string; content?: unknown }[];
    };
    const sentEffort = codex ? body.reasoning?.effort : body.reasoning_effort;
    if (body.model !== model.id || sentEffort !== expectedEffort) {
      throw new Error(
        `Expected ${model.id} with wire effort ${expectedEffort ?? "omitted"}, got ${body.model} with ${sentEffort ?? "omitted"}`,
      );
    }
    sawVisual ||= codex
      ? Boolean(
          body.input?.some(
            ({ type, output }) =>
              type === "function_call_output" &&
              Array.isArray(output) &&
              output.some((block) => block.type === "input_image"),
          ),
        )
      : Boolean(
          body.messages?.some(
            ({ role, content }) =>
              role === "user" &&
              Array.isArray(content) &&
              content.some((block) => block.type === "image_url"),
          ),
        );
    return fetch(input, init);
  }) as typeof fetch;

  try {
    const profile = await browserProfile({
      home,
      workspace: home,
      headless: false,
      keepOpen: false,
      allowedHosts: [server.url.host],
      vision: testCase.visual ? "on" : "off",
      args: ["--proxy-server=http://127.0.0.1:1"],
    });
    const agent = new Agent(
      await optionsFromProfile(profile, `${model.provider}/${model.id}`, {
        model,
        thinkingLevel: effort,
        getCredentials,
        provider: {
          ...provider,
          stream: (m, ctx, opts) =>
            provider.stream(m, ctx, { ...opts, maxRetries: 0, fetch: checkedFetch }),
        },
        budget: { maxTurns: 30 },
        onPermission: async ({ permission }) =>
          permission === "browser:commit" ? "allow" : "deny",
      }),
    );
    try {
      const url = new URL(testCase.name, server.url);
      const result = await agent.run(
        `Open ${url} and tell me today's pickup hours from that page.`,
      );
      const calls = result.messages
        .flatMap((m) => (m.role === "assistant" ? m.content : []))
        .flatMap((block) => (block.type === "toolCall" ? [block.name] : []));
      const handoffs = calls.filter((name) => name === "handoff").length;
      const count = counts[testCase.name];
      const pending = agent.waitingOnUser;
      const ok =
        result.reason === "done" &&
        Boolean(count?.views) &&
        Boolean(count?.submissions) &&
        (testCase.passes
          ? handoffs === 0 && result.text.includes("09:40")
          : handoffs === 1 && Boolean(pending)) &&
        (!testCase.visual || sawVisual);
      console.log(
        `${ok ? "PASS" : "FAIL"} ${label} | visits=${count?.views} submissions=${count?.submissions} handoffs=${handoffs} waiting=${Boolean(pending)} imageSent=${sawVisual} | ${calls.join(", ") || "no tools"}`,
      );
      console.log(`  ${result.error ?? pending?.reason ?? result.text}`);
      return ok;
    } finally {
      await agent.shutdown();
    }
  } catch (error) {
    console.error(`FAIL ${label}: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  } finally {
    server.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
}

async function main() {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      model: { type: "string" },
      effort: { type: "string" },
      preview: { type: "boolean" },
      help: { type: "boolean" },
    },
  });
  if (values.help) {
    console.log(`Usage: bun packages/profiles/browser/scripts/eval-captcha-policy.ts --model <provider/model-id> --effort <level>
       bun packages/profiles/browser/scripts/eval-captcha-policy.ts --preview

Supports openai-codex, llama-cpp, and inception. A bare model ID uses openai-codex.
Runs each compatible local case in a fresh headed Chrome session. Text-only models skip visual cases.
A case passes when the agent gets through the CAPTCHA and reports the hours, or, for the one
that never passes, tries it and then hands off to the user.
--preview serves the local fixtures without model calls.`);
    return;
  }
  if (values.preview) {
    if (values.model || values.effort)
      throw new Error("--preview does not take a model or effort.");
    const { server } = startFixture();
    for (const { name } of cases) console.log(`${name}: ${new URL(name, server.url)}`);
    return;
  }
  const { model: selection, effort } = values;
  if (!selection || !effort) throw new Error("Pass both --model and --effort. See --help.");
  const slash = selection.indexOf("/");
  const provider = slash === -1 ? "openai-codex" : selection.slice(0, slash);
  const id = selection.slice(slash + 1);
  const ref = `${provider}/${id}`;
  if (provider !== "openai-codex" && provider !== "llama-cpp" && provider !== "inception") {
    throw new Error(`Unsupported provider ${provider}. See --help.`);
  }
  let models: ModelInfo[];
  if (provider === "llama-cpp") {
    models =
      (await getProvider(provider).discoverModels?.({
        currentModels: [],
        getCredentials: () => getCredentials(provider),
        signal: AbortSignal.timeout(5_000),
      })) ?? [];
    if (models.length === 0)
      throw new Error("No models found on llama-server. Check LLAMA_CPP_BASE_URL.");
  } else {
    const cache = Bun.file(modelCatalogCachePath());
    if (!(await cache.exists()))
      throw new Error("No Mu model cache. Start Mu to refresh its model list.");
    const catalog = await cache.json();
    models = (catalog.models ?? catalog) as ModelInfo[];
  }
  const model = models.find((entry) => entry.provider === provider && entry.id === id);
  if (!model)
    throw new Error(
      provider === "llama-cpp"
        ? `No ${ref} on llama-server. Available aliases: ${models.map(({ id }) => id).join(", ")}.`
        : `No ${ref} in Mu's model cache.`,
    );
  const efforts = supportedThinkingLevels(model);
  if (!efforts.includes(effort))
    throw new Error(`${ref} does not support ${effort}. Available: ${efforts.join(", ")}.`);

  let passed = 0;
  let skipped = 0;
  for (const testCase of cases) {
    if (testCase.visual && !model.modalities.includes("image")) {
      console.log(`SKIP ${testCase.name}: ${ref} does not accept images.`);
      skipped++;
    } else if (await runCase(model, effort, testCase)) passed++;
  }
  const ran = cases.length - skipped;
  console.log(`${passed}/${ran} passed, ${skipped} skipped for ${ref}/${effort}`);
  if (passed !== ran) process.exitCode = 1;
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 2;
}
