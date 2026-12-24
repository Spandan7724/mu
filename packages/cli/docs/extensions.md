# Extensions

An extension is a TypeScript or JavaScript file that adds tools, slash commands, model providers and hooks to Mu. Mu loads approved extensions when it starts.

> [!CAUTION]
> Approved extensions run with your OS permissions. Review the whole file, including any dynamic code it runs. Approval is not a sandbox.

## Where to put extensions

| Folder | Loaded for |
|---|---|
| `~/.mu/extensions/` | Every project |
| `.mu/extensions/` | This project |

Run `/extensions` to see discovered files and their status. New, previously unreviewed, and changed files stay inactive, even with `--allow-all`. Run `/extensions review guard` for `guard.ts`. Check the source and scope, then type the displayed `/extensions approve guard <revision>` command. Run `/reload-extensions` to apply. Use `/extensions disable guard` and reload to turn it off. Headless sessions never prompt or approve files.

Use a self-contained `.ts` or `.js` file. Bundle runtime dependencies first. Type-only imports and built-in `node:` modules are supported. Mu executes the reviewed source in memory, not a fresh read of the file. Approvals are specific to the profile, location, source and optional metadata. Don't use symlinks. An optional `guard.ts.mu.json` sidecar can specify `{"id":"personal.guard","apiVersion":1,"profiles":["coding"],"uiOnly":true}`. IDs must be unique lowercase letters and numbers separated by dots or hyphens, starting with a letter. Without a sidecar the filename without its extension supplies the ID.

## Reload extensions

After adding, editing, or removing an extension, run `/reload-extensions` in the main conversation. Mu saves the session, restarts in the same terminal, and reopens the conversation with the current model and permission mode. Wait for background work to finish and close any side conversation first. On systems without process replacement, restart Mu manually.

`/reload` only refreshes instruction files.

## Recover from a broken extension

Run `mu --safe-mode` or `mu --safe-mode --resume <session>` to start without importing personal or project extensions. Mu also skips skills, Markdown commands, and MCP servers. Run `/extensions disable <id>` or move the broken file out of the extension folder, then restart without the flag. `/reload-extensions` keeps safe mode on.

Safe mode supports the built-in coding and browser profiles in the standalone app, `-p`, and `--rpc`. It can't attach to a live `mu agents` session or load a custom profile. It doesn't sandbox tools or change your permission mode. To skip coding instructions too, add `--no-instructions`.

## Customize the interface

In an interactive coding session, ask Mu to "Show a context progress bar above my input box." The `mu_layout` tool moves the built-in meter immediately and saves the change for this project. You don't need an extension or a restart. In plan mode, Mu can inspect the layout but can't change it.

Run `/layout` to see your widgets. To move the meter yourself, run `/layout move mu.status/context editor.above`. Use `/layout undo` to undo the last layout change, including one Mu made. `/layout reset` clears local overrides, not your extension files.

To add a personal meter with customization API 1:

1. Run `/customize meter home`. Check the proposed file and path. Use `project` instead of `home` to put it under the current directory.
2. Type the displayed `/customize apply <revision>` command to create the file. This doesn't approve it. Mu won't overwrite an existing file.
3. Run `/extensions review meter`, approve the displayed revision, then run `/reload-extensions`. The meter shows **Context unavailable** until Mu has a measurement and a limit.
4. Run `/layout move meter/usage footer.right`, then `/layout collapse meter/usage`. The placement and compact label persist in this project. Use `/layout expand meter/usage` to restore the label.

`/customize undo` removes the last file created by a template in this project and profile, even after restart. It refuses to delete a modified file. Reload to unload it. This is separate from `/undo` and `/layout undo`. Disabling or removing a file keeps its saved preferences. Reinstalling identical approved code at the same location can reactivate it. Disable it first to revoke approval.

### Register a widget

```ts
import type { Extension } from "@mu-agent/mu";

export default {
  name: "meter",
  activate(api) {
    api.ui?.registerWidget({
      id: "usage",
      slot: "editor.above",
      create: () => ({
        render: s => ({
          type: "meter",
          label: s.collapsed ? "ctx" : "Context",
          value: s.tokens,
          limit: s.tokens ? s.limit : 0,
        }),
      }),
    });
  },
} satisfies Extension;
```

Register during activation. Mu creates an instance for each mounted view. `render` returns a string, a `text` or `meter` node, or a `row`, `column`, `box`, or `list` with `children`. Keep it synchronous and free of I/O. Mu clips output to terminal cells and strips control characters. Use `api.ui.invalidate()` after an event changes what the widget displays. Return an optional `dispose()` on the instance to release view resources.

Slots are `header`, `editor.above`, `editor.below`, `footer.left`, `footer.right`, `sidebar.left`, `sidebar.right`, and `overlay`. Change `composer.above` in old layout files to `editor.above`. Use `/layout hide <id>`, `show`, `order <id> <number>`, `replace`, or `append`. A replacement takes the widget slot, not the host's approval controls or composer. A failed render appears in `/extensions`.

Use `/layout open <id>` to focus a widget with an `input(key, index)` handler. Escape returns to the composer. A wide fullscreen sidebar accepts clicks. Inline and fullscreen below 97 columns show a compact row above the editor. Overlays use the same rows when opened. The app can omit widgets to fit host controls. Headless and RPC sessions have no interactive view. Managed attachments only import separately approved `uiOnly` extensions for local presentation.

To format your own display messages, register `api.ui?.registerMessage("notice", (text, columns) => text)`. In an extension named `demo`, this handles `customType: "demo/notice"` with `display: true`, both live and on replay. It receives text, not hidden context or message details. Return a widget node. Mu clips it to eight rows and leaves the stored message unchanged.

### Save widget data

`await api.state?.read("project")` returns `value`, `schema`, and `revision`. Pass that revision to `await api.state?.save("project", revision, value, schema)`. On a conflict, read again before saving. Store JSON only, up to 64 KiB including metadata per owner and scope. Don't store credentials. `global` follows the profile across projects. `project` also uses the canonical project directory. `session` requires an open session and starts fresh on a fork or new conversation. Use it after activation, not during registration.

Run `/extensions restore <owner> <scope>` to restore the previous backup. To delete both the data and its backup, run `/extensions purge <owner> <scope> confirm`. Use `mu.layout project` for the local layout. Restart after recovery. An unknown newer storage version blocks writes. Keep a copy before downgrading.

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

Save it as `.mu/extensions/guard.ts`, run `/extensions review guard`, approve it, then run `/reload-extensions`. `/utc` appears in the command menu, and the model can call `utc_now`.

The `import type` line gives you type checking in an editor where `@mu-agent/mu` is installed. Mu doesn't need it at runtime. Don't import a runtime copy of `@mu-agent/mu` or another `@mu-agent/*` package in an extension. A second copy shares no classes or registries with the one running Mu, and Mu prints a warning that names both versions.

## Activation and cleanup

Mu publishes registrations only after `activate` succeeds. If it throws or rejects, Mu discards those registrations and calls the extension's optional `deactivate` function. Make cleanup safe even if setup only partially completed. Mu can't undo file writes or other external effects for you.

Use `api.onDispose(cleanup)` for each resource you open. Mu runs these callbacks in reverse order before deactivation, including after failed setup. On shutdown, Mu calls `deactivate` in reverse activation order. A cleanup error goes to the extension log and doesn't stop other extensions from closing.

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
