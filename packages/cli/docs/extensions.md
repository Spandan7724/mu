# Extensions

An extension is a TypeScript or JavaScript file that adds tools, slash commands, model providers and hooks to Mu. Mu loads extensions when it starts, with no build step.

> [!CAUTION]
> Extensions run inside Mu with your user's permissions, and Mu loads the ones in a project's `.mu/extensions/` folder without asking. Check that folder before you run Mu in a repository you don't trust.

## Where to put extensions

| Folder | Loaded for |
|---|---|
| `~/.mu/extensions/` | Every project |
| `.mu/extensions/` | This project |

Mu loads every `.ts` and `.js` file in these folders, in alphabetical order. If an extension fails to load, Mu reports it and loads the rest.

## Reload extensions

After adding, editing, or removing an extension, run `/reload-extensions` in the main conversation. Mu saves the session, restarts in the same terminal, and reopens the conversation with the current model and permission mode. Wait for background work to finish and close any side conversation first. On systems without process replacement, restart Mu manually.

`/reload` only refreshes instruction files.

## Recover from a broken extension

Run `mu --safe-mode` or `mu --safe-mode --resume <session>` to start without importing personal or project extensions. Mu also skips skills, Markdown commands, and MCP servers. Move the broken file out of the extension folder, then restart without the flag. `/reload-extensions` keeps safe mode on.

Safe mode supports the built-in coding and browser profiles in the standalone app, `-p`, and `--rpc`. It can't attach to a live `mu agents` session or load a custom profile. It doesn't sandbox tools or change your permission mode. To skip coding instructions too, add `--no-instructions`.

## Write an extension

An extension's default export has a `name` and an `activate` function. `activate` receives the extension API, which it uses to register what it adds. This extension adds a tool, a slash command and a hook that blocks force pushes:

```ts
import type { Extension } from "@mu-agent/mu";

const extension: Extension = {
  name: "guard",
  activate(api) {
    api.onToolCall(({ toolName, args }) => {
      const command = typeof args.command === "string" ? args.command : "";
      if (toolName === "bash" && /\bgit\s+push\b.*--force/.test(command)) {
        return { block: true, reason: "Force pushes are blocked by the guard extension." };
      }
      return undefined;
    });

    api.registerTool({
      name: "utc_now",
      description: "Return the current time in UTC as an ISO 8601 string.",
      inputSchema: { type: "object", properties: {} },
      isConcurrencySafe: () => true,
      execute: async () => ({ content: [{ type: "text", text: new Date().toISOString() }] }),
    });

    api.registerCommand({
      name: "utc",
      description: "Print the current UTC time",
      run: ({ print }) => print(new Date().toISOString()),
    });
  },
};

export default extension;
```

Save it as `.mu/extensions/guard.ts` and run `/reload-extensions` in the interactive app. `/utc` appears in the command menu, and the model can call `utc_now`.

The `import type` line gives you type checking in an editor where `@mu-agent/mu` is installed. Mu doesn't need it at runtime. Don't import a runtime copy of `@mu-agent/mu` or another `@mu-agent/*` package in an extension. A second copy shares no classes or registries with the one running Mu, and Mu prints a warning that names both versions.

## Activation and cleanup

Mu publishes registrations only after `activate` succeeds. If it throws or rejects, Mu discards those registrations and calls the extension's optional `deactivate` function. Make cleanup safe even if setup only partially completed. Mu can't undo file writes or other external effects for you.

On shutdown, Mu calls `deactivate` in reverse activation order. A cleanup error goes to the extension log and doesn't stop other extensions from closing.

## The extension API

| Method | Use |
|---|---|
| `registerTool(tool)` | Add a tool the model can call. `inputSchema` is a JSON Schema object. |
| `registerCommand(command)` | Add a slash command. |
| `registerProvider(provider)` | Add a model provider. |
| `registerModels(models)` | Add models to the model list. |
| `registerRenderer(toolName, renderer)` | Control how a tool's calls appear in the app. |
| `registerContextProvider(provider)` | Add context to the conversation before each request. |
| `on(eventType, handler)` | Run code on an agent event, such as `tool_execution_end` or `agent_end`. |
| `onToolCall(handler)` | Inspect a tool call before it runs. Return `{ block: true, reason }` to stop it, or `{ args }` to change its arguments. |
| `onToolResult(handler)` | Inspect or change a tool's result before the model sees it. |
| `onInput(handler)` | Inspect or change what the user typed before it's sent. |
| `onContext(handler)` | Change the messages sent to the model for a request. |
| `log(message)` | Write to Mu's extension log. |

Hooks run in the order the extensions loaded, before the permission check. A blocked tool call isn't run, and the model receives your `reason`, or `Blocked by an extension` if you didn't give one.

`onToolCall` runs for tools that exist. A call to a tool name that no extension or profile registered fails before hooks see it.
