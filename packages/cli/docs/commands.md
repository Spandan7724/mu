# Markdown commands

A Markdown command is a prompt you reuse. Save it as a Markdown file, and its name becomes a slash command in the app and in `mu -p`.

## Create a command

Save a file in `.mu/commands/` for the project, or in `~/.mu/commands/` for every project. The file name without `.md` is the command name. This file, `.mu/commands/review-pr.md`, adds `/review-pr`:

```md
---
description: Review a pull request
---

Review pull request #$1. Run `gh pr diff $1`, check it against the conventions in AGENTS.md,
and list problems by severity. Don't change any files.
```

Run it with an argument:

```text
/review-pr 142
```

## Arguments

| Placeholder | Replaced with |
|---|---|
| `$ARGUMENTS` | Everything you typed after the command name |
| `$1` to `$9` | The first to ninth word you typed after the command name |

If the file uses no placeholder and you type arguments, Mu adds them to the end of the prompt.

## Frontmatter

| Key | Effect |
|---|---|
| `description` | Shown in the command menu. Defaults to `Run the <name> command`. |
| `model` | Runs the command on this model instead of the current one, for example `anthropic/claude-haiku-5`. |
| `allowed-tools` | Limits the run to these tools, as a list or a comma-separated string. |

Your message shows only what you typed. The expanded prompt goes to the model with it.
