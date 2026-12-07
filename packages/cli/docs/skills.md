# Skills

A skill is a folder of instructions, and sometimes scripts, for a particular kind of task. The model sees each skill's name and description, and loads the full instructions when a task matches. Mu finds skills installed for other agents too, so a skill added with `npx skills add <repo>` works without extra setup.

## Write a skill

A skill is a folder with a `SKILL.md` file. Its frontmatter needs a `name` and a `description`:

```md
---
name: release-notes
description: Write release notes from the commits since the last tag. Use when asked for a changelog or release notes.
---

1. Run `git describe --tags --abbrev=0` to find the last tag.
2. List the commits since then with `git log <tag>..HEAD --oneline`.
3. Group them under Features, Fixes and Internal, and skip merge commits.
```

The description is what the model uses to decide when the skill applies, so say what the skill does and when to use it.

## Where Mu looks

Mu looks for skill folders in these locations, in every directory from the current one up to the repository root, and then in your home directory:

- `.mu/skills`
- `.agents/skills`
- `.claude/skills`
- `.codex/skills`
- `.opencode/skills`

For opencode, the location in your home directory is `~/.config/opencode/skills`.

## Use a skill

The model loads a skill when a task matches its description. You can also run one yourself:

- Type `/<skill-name>`, optionally followed by a request: `/release-notes since v0.3.0`.
- Mention it as `$skill-name` anywhere in a message.
- In a headless run: `mu -p "/release-notes"`.

Your message shows only what you typed. The skill's instructions go to the model with it.

## Turn skills on and off

`/skills` lists the skills Mu found and where each came from. For each skill, choose:

| State | Effect |
|---|---|
| `on` | The model can load it, and you can run it. |
| `manual` | Only you can run it. The model doesn't see it. |
| `off` | Mu ignores it. |

Mu saves these choices by skill name in `~/.mu/config.json`. A skill you haven't set is `on`, unless its frontmatter has `disable-model-invocation: true`, which makes it `manual`.

A skill's `allowed-tools` frontmatter is shown in `/skills`, but it doesn't grant any permission. The skill's commands go through the normal [permission checks](permissions.md).
