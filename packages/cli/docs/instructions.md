# Project instructions

Instruction files tell the coding agent how your project works: how to build and test it, conventions to follow, and what to avoid. Mu reads them at the start of each session and sends them to the model with your requests.

## Write an AGENTS.md

Create `AGENTS.md` at the root of your repository:

```md
# Project notes

- Run `bun test` for tests and `bun run lint` before committing.
- Source is in `src/`, tests sit next to the file they test.
- Don't edit files under `generated/`; run `bun run codegen` instead.
```

Type `/instructions` to see which files Mu loaded. After you edit an instruction file, type `/instructions reload` or `/reload` to load the new version in the current session.

## Where Mu looks

Mu starts in the current directory and walks up to the project root, which is the nearest directory that contains `.git`. In each directory from the root down to the current directory, it loads the first of these files that exists:

1. `AGENTS.override.md`
2. `AGENTS.md`
3. `.mu/AGENTS.md`
4. `CLAUDE.local.md`
5. `CLAUDE.md`
6. `.claude/CLAUDE.md`

Instructions for every project go in `~/.mu/AGENTS.md`. If that file doesn't exist, Mu uses `~/.claude/CLAUDE.md`.

An administrator can set instructions for every user of a machine in `/etc/mu/AGENTS.md`, or `%ProgramData%\mu\AGENTS.md` on Windows.

When instructions conflict, later ones win. Mu loads the machine-wide file first, then your global file, then the project root, then each directory closer to where you started Mu. Within one directory, `AGENTS.override.md` replaces `AGENTS.md`.

When the agent reads a file in a subdirectory that has its own `AGENTS.md`, Mu loads that file then.

## Split instructions into rules

For larger projects, put instructions in separate Markdown files under `.mu/rules/`. Mu also reads `.claude/rules/`. A rule without frontmatter is loaded with the project's other instructions.

A rule with `paths` in its frontmatter is loaded only when the agent reads a file that matches one of its patterns:

```md
---
paths:
  - "migrations/**"
---

Every migration needs a matching down migration. Never edit a migration that has shipped.
```

## Import other files

A line in an instruction file can import another file with `@` followed by its path:

```md
See @docs/testing.md for how the test suite is organized.
```

Mu loads the imported file with the instructions. Imports can be nested up to five levels deep. An import must point to a text file inside the project, or inside your home directory for the global file. Mu ignores `@` text inside code spans and code blocks.

## Settings

Put an `instructions` object in `~/.mu/config.json` or `.mu/config.json`. Project values override yours.

| Key | Default | Effect |
|---|---|---|
| `enabled` | `true` | Set to `false` to load no instruction files. |
| `fallbackFilenames` | `[".mu/AGENTS.md", "CLAUDE.local.md", "CLAUDE.md", "CLAUDE.MD", ".claude/CLAUDE.md"]` | Files to look for in each directory when there's no `AGENTS.md`. |
| `projectRootMarkers` | `[".git"]` | Files or directories that mark the project root. An empty list makes the current directory the root. |
| `imports` | `true` | Set to `false` to ignore `@` imports. |
| `claudeRules` | `true` | Set to `false` to skip `.claude/rules/`. |

To load no instruction files for one run, pass `--no-instructions`.
