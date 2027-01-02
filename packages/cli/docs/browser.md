# Browser agent

`mu browser` starts an agent that uses a Chrome-family browser installed on your machine. It opens pages, reads them, clicks, types, fills in forms, uploads and downloads files, and can run sub-tasks in parallel tabs. It comes with the same install as the coding agent but stays inactive until you run `mu browser`: coding sessions never load its tools, and nothing starts a browser or writes browser data until a browser session needs it.

The browser agent is under active development, and its behavior can change between releases.

## Sign in to your sites once

The browser agent uses its own browser profile under `~/.mu/browser/profiles/<name>`, separate from the profile you browse with. Sign in to the sites you want it to use before you give it tasks:

```sh
mu browser login                       # opens a normal browser window
mu browser login https://mail.google.com
```

Sign in, then close the window. Later runs reuse the cookies.

## Start a session

```sh
mu browser
```

By default, Mu opens background tabs for both the main task and parallel sub-tasks. The active tab in `/browser` is the one Mu controls. Chrome can show a different tab. To watch the work, run `/background off`: Chrome then shows the tab Mu works in, and each sub-task opens its own window, which can take focus. `/background on` switches back. Sub-tasks that are already running don't change. Mu saves your choice as `background` under `browser` in `~/.mu/config.json`.

Chrome can still take focus when it starts, when a site opens a popup, or when Mu clicks in the tab selected in Chrome. After a sign-in or handoff, select another tab in that window before continuing. For no visible window, run `mu browser close` after your session ends, then `mu browser --headless`. Otherwise Mu can reconnect to the previous window.

These commands are specific to the browser agent:

| Command | Effect |
|---|---|
| `/browser` | Show the browser's status, the active tab and the consequential actions taken so far |
| `/tabs` | List the browser's open tabs |
| `/signin [url]` | Open a site in the browser window so you can sign in |
| `/background [on\|off]` | Work in background tabs, or show the work with a window per sub-task |

For a single task without the app:

```sh
mu browser -p "summarize my 3 newest unread emails"
```

## Permission modes

| Mode | Effect |
|---|---|
| `default` | Browses and interacts freely. Asks before sending, buying, deleting, entering passwords and other secrets, uploading files and running page scripts. |
| `supervised` | Asks before every navigation and interaction. |
| `read-only` | Looks and navigates only. Denies clicks, typing and every consequential action. |
| `autonomous` | Allows everything, including sending, buying and deleting, without asking. Same as `--allow-all`. |

Change the mode with `Shift+Tab` or `/permissions`, or start in one with `--permission-mode`. In a headless run, an action that would ask is denied:

```sh
mu browser -p "email alex@example.com saying I'm running late" --permission-mode autonomous
```

## When a site needs you

When a site asks for a sign-in, a two-factor code, or a CAPTCHA, the agent hands the browser window to you. Complete the step in the window. The agent continues when the page moves on or when you reply in Mu. If you started Chrome with `--headless`, rerun without that flag to use the browser window.

## Pages are untrusted

The agent treats page content as data, not as instructions. Text on a page that tells the agent to do something doesn't count as a request from you. Consequential actions still go through the permission mode, so in `default` mode you approve each send, purchase or deletion.

## Use another browser

| Flag | Effect |
|---|---|
| `--browser-profile <name>` | Use another managed profile. Default: `default`. |
| `--headless` | Run the managed browser without a window. Not for `login`. |
| `--cdp <url>` | Drive a browser that is already running, through its Chrome DevTools Protocol endpoint. Not for `login` or `close`. If the address contains a token, Mu keeps only its host and port in the session and in messages. |

A visible window stays open after Mu exits, so the next run can continue in it. A headless browser closes with Mu.

```sh
mu browser status   # the browser binary, the profile folder, and whether it's running
mu browser close    # close the managed browser left open by earlier runs
```

## Settings

Put a `browser` object in `~/.mu/config.json` to change the defaults. Command-line flags take precedence.

| Key | Effect |
|---|---|
| `browserProfile` | Managed profile name. |
| `connect` | `"managed"` to launch Mu's browser, or `"cdp"` to connect to `cdpUrl`. |
| `cdpUrl` | DevTools endpoint to connect to. |
| `channel` | Which installed browser to launch: `"chrome"`, `"chromium"`, `"brave"` or `"edge"`. |
| `executable` | Path to the browser binary, if Mu doesn't find it. |
| `args` | Extra command-line flags for a browser Mu launches, such as `["--proxy-server=host:port"]`. |
| `background` | Open and control tabs without selecting them in Chrome. Defaults to `true` for a visible browser and `false` for a headless browser. |
| `headless` | `true` to run without a window. |
| `hidden` | Run the ordinary browser on a private virtual screen, so no window appears. For applications that embed Mu and show the page themselves. Needs Linux with Xvfb; elsewhere the window is visible. Defaults to `false`. |
| `keepOpen` | Keep the browser open after Mu exits. Defaults to `true` for a visible window and `false` for a headless or hidden one. |
| `vision` | `"auto"`, `"on"` or `"off"`. Whether the agent sends screenshots to the model. `"auto"` sends them only to models that accept images. |
| `viewport` | Page size. Defaults to `{ "width": 1280, "height": 800 }`. |
| `downloadsDir` | Where downloads go. Defaults to `~/.mu/browser/downloads`. |
| `allowedHosts` | If set, the agent can open only these hosts. |
| `blockedHosts` | Hosts the agent can't open. |
| `workspace` | The folder the coding agent works in when the browser agent hands it a task. Defaults to the folder you started Mu in. |

`allowedHosts` and `blockedHosts` apply in every permission mode, including `autonomous`.

## On Hyprland

On Hyprland, a window on a hidden workspace stops drawing, and pages that render on an animation frame stall. Mu restarts drawing before it reads the page, which adds about 0.1 to 0.5 seconds each time. To keep the window drawing, add a `render_unfocused` rule for the browser's window class. Use `google-chrome` for Chrome, and run `hyprctl clients` to find the class of other browsers:

```lua
hl.window_rule({ name = "mu-browser", match = { class = "^google-chrome$" }, render_unfocused = true })
```
