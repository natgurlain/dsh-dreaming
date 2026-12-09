# Changelog

## Unreleased

- **Skills for every workspace** ([#7](https://github.com/natgurlain/dsh-dreaming/issues/7)). After the workspaces are dreamed, each live workspace skill is checked once per version. Code keeps it in its project when it names the project's folder or name, a folder on this computer, or one of the project's own scripts; the model judges the rest. A skill that fits any project moves to global memory with its old versions and a note of where it was learned, and that workspace's dreams still improve it. Skills global memory has, had or repeats stay where they are; skills from temporary folders never move. The report lists the moves under "Now in every workspace", and `/dream skills undo <name>` moves a skill back for good. Turn it off with `shareSkills: false`.
- A workspace skill and a global skill of the same name are no longer both offered: the workspace's wins.

## 0.4.0

- Skills go live by themselves after code checks, improve in later dreams (old versions kept), and are archived when unused. `/dream learn` makes a skill from a chat.
