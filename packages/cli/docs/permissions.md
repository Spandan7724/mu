# Permissions

Before the coding agent runs a tool, Mu checks the call against permission rules. The check allows the call, asks you, or denies it. The permission mode sets the defaults, and rules you write in config files adjust them for particular commands and paths.

These checks are rules inside Mu. They don't restrict what a command can do once it runs, and Mu has no operating system sandbox. To isolate Mu from the rest of your system, run it in a container or virtual machine.

## Permission modes

| Mode | Reading files | Editing files | Shell commands |
|---|---|---|---|
| `default` | Allowed | Asks | Asks, except read-only inspection |
| `accept-edits` | Allowed | Allowed | Asks, except read-only inspection |
| `plan-readonly` | Allowed | Denied | Denied, except read-only inspection |
| `yolo` | Allowed | Allowed | Allowed |

Read-only inspection covers commands such as `cat`, `ls`, `grep`, `head`, `wc`, `rg`, `find` without `-exec` or `-delete`, and `git status`, `git diff`, `git log`, `git show` and `git branch`.

`plan-readonly` also denies writing to, stopping or detaching background shells. In `yolo`, Mu allows every call except those denied by your own rules.

To change the mode, press `Shift+Tab` to cycle through the modes, or type `/permissions` to choose one. To start in a mode, pass `--permission-mode <mode>`. `--allow-all` is the same as `--permission-mode yolo`.

Mu saves the mode you choose in the app in `~/.mu/config.json`, separately for each profile, and the app starts in that mode next time. This includes `yolo`. A mode passed with `--permission-mode` applies to that run and isn't saved.

## Answer a permission request

When a call needs approval, Mu shows the command, or the diff for a file change, and waits. You can answer:

| Answer | Effect |
|---|---|
| **allow once** | Runs this call. |
| **allow for session** | Runs this call and allows matching calls until Mu exits. |
| **always allow** | Runs this call and saves a rule in `.mu/config.local.json`, so matching calls are allowed in this project from now on. |
| **deny** | Skips the call. You can add a message that tells the model why or what to do instead. |

The request shows the rule that **allow for session** and **always allow** would add. For a shell command, the rule is usually a command prefix, such as `bun run test *`.

A shell line with several commands, such as `bun test && git push`, is checked one command at a time. The line runs only if every command in it is allowed.

`/permissions` also lists the rules you have saved and deletes them.

## Headless runs

`mu -p` can't ask you anything. A call that would ask is denied, Mu prints the denial to stderr, and the run continues without it. Choose a mode that allows what the task needs:

```sh
mu -p "fix the typo in README.md" --permission-mode accept-edits
mu -p "make the failing tests pass" --allow-all --max-turns 40
```

## Write rules

A rule matches a tool and a pattern, and gives an action:

```json
{ "permission": "bash", "pattern": "git push *", "action": "deny" }
```

| Field | Value |
|---|---|
| `permission` | The tool name, such as `bash`, `edit`, `write` or `mcp_call`. `*` matches any characters. |
| `pattern` | What the call acts on: the command for `bash`, the file path for `edit` and `write`. `*` matches any characters. |
| `action` | `allow`, `ask` or `deny`. |

A pattern that ends with ` *` also matches the command without arguments, so `git push *` matches both `git push` and `git push origin main`.

Put rules in a `permissions` array. Mu reads three files, in this order:

1. `~/.mu/config.json`: your rules for every project.
2. `.mu/config.json`: rules for the project, which you can commit for everyone who works on it.
3. `.mu/config.local.json`: rules saved by **always allow**. Mu adds this file to `.mu/.gitignore`.

When several `allow` and `ask` rules match a call, the last one wins, so a rule in `.mu/config.local.json` overrides the same rule in `.mu/config.json`, and both override `~/.mu/config.json`. A call that no rule or mode allows is asked.

A `deny` rule you write in any of the three files wins over every `allow`, in every mode, including `yolo`. An **always allow** answer or an `allow` rule in another file can't override it. Use a `deny` rule for commands that must never run:

```json
{
  "permissions": [
    { "permission": "bash", "pattern": "bun test *", "action": "allow" },
    { "permission": "bash", "pattern": "git push *", "action": "deny" },
    { "permission": "edit", "pattern": "migrations/*", "action": "ask" }
  ]
}
```
