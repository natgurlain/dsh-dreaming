# Changelog

## Unreleased

- **Skills for every workspace** ([#7](https://github.com/natgurlain/dsh-dreaming/issues/7)). After the workspaces are dreamed, each live workspace skill is checked once per version. Code keeps it in its project when it names the project's folder or name, a folder on this computer, or one of the project's own scripts; the model judges the rest. A skill that fits any project moves to global memory with its old versions and a note of where it was learned, and that workspace's dreams still improve it. Skills global memory has, had or repeats stay where they are; skills from temporary folders never move. The report lists the moves under "Now in every workspace", and `/dream skills undo <name>` moves a skill back for good. Turn it off with `shareSkills: false`.
- **Backup with git** ([#9](https://github.com/natgurlain/dsh-dreaming/issues/9)). The memory folder is a git repository: a minute after memory or skills change, and after every automatic dream, what changed is committed, and pushed when `backup.git.remote` is set (empty: local history only). Every changed file passes the redaction dreams use, and one that looks like it holds a secret stays out. `.gitignore` leaves out the working files of dreams, locks, temporary files, caches and this computer's own state. Git never prompts: SSH in batch mode, no signing, no hooks. A failed push is retried with the next backup. The README explains how another computer restores from the remote. Settings: `backup.git.enabled` (on), `backup.git.remote`, `backup.git.branch` (`main`). A copy of another machine's memory is not backed up.
- A workspace skill and a global skill of the same name are no longer both offered: the workspace's wins.

## 0.4.0

- Skills go live by themselves after code checks, improve in later dreams (old versions kept), and are archived when unused. `/dream learn` makes a skill from a chat.
