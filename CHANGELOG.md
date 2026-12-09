# Changelog

## Unreleased

- **Skills for every workspace** ([#7](https://github.com/natgurlain/dsh-dreaming/issues/7)). After the workspaces are dreamed, each live workspace skill is checked once per version. Code keeps it in its project when it names the project's folder or name, a folder on this computer, or one of the project's own scripts; the model judges the rest. A skill that fits any project moves to global memory with its old versions and a note of where it was learned, and that workspace's dreams still improve it. Skills global memory has, had or repeats stay where they are; skills from temporary folders never move. The report lists the moves under "Now in every workspace", and `/dream skills undo <name>` moves a skill back for good. Turn it off with `shareSkills: false`.
- **Skills shared with Claude Code** ([#8](https://github.com/natgurlain/dsh-dreaming/issues/8)). Every live global skill is copied to `~/.claude/skills/dsh-<name>/SKILL.md` and kept in step when it changes, is archived, undone or rejected. Only global skills: they fit any project, and copies in project folders would leave new files in your repositories. What was written is listed with hashes in `claude-code-export.json`; a copy is only rewritten or removed while it holds exactly what was written, so your own skills and copies you edited are left alone. Your own Claude Code skills (`~/.claude/skills`, not plugin skills, not the `dsh-` copies) are offered to DSH read-only, ranked after every skill folder DSH reads itself (DSH 0.2.3 does not read `~/.claude/skills`), and dreams do not draft copies of them. New ones appear within 30 seconds. Settings: `claudeCodeSkills.export`, `claudeCodeSkills.import` (both on), `claudeCodeSkills.dir`. A copy of another machine's memory (dsh-remote) exports nothing.
- A workspace skill and a global skill of the same name are no longer both offered: the workspace's wins.

## 0.4.0

- Skills go live by themselves after code checks, improve in later dreams (old versions kept), and are archived when unused. `/dream learn` makes a skill from a chat.
