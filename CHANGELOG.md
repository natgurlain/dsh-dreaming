# Changelog

## 0.8.0

- **A global rule that guards a risky step is no longer put aside by a project's note.** Merging counts as a risky step now, next to deploying, deleting, spending and the rest. A project's own note still wins over any other global note, and over a guard only when the user said in that project that the very step needs no asking. Until now any project note won, so a rule such as "merge only the commit the user approved" stopped loading in projects that merely said "commit and push as you go".
- **A global note put aside in a project comes back when it says something else.** Only its id was kept, so a note that had been reworded into a different rule stayed hidden. What it said is now kept with the id. The next automatic check brings back what earlier versions put aside and this one would not; what you put aside on the Memory page stays.
- **Global rules no longer overwrite each other.** A new rule replaced the text of any global note it shared one project note with, so rules turned into other rules and were lost. A rule now has to say much the same thing, or rest on the same notes, to refine an existing one; otherwise it becomes a note of its own.
- **Every project counts towards global memory.** With more than 200 notes, only those of the first projects (by folder key) were compared. The model now sees up to 300, shared out over all projects, the notes loaded into their chats first.

## 0.7.2, 0.7.3

- Works with DSH 0.3.x. The README links the other plugins.

## 0.7.1

- **A note that guards a risky step is never settled away.** When one note of a pair forbids or gates uploading, deploying, deleting, spending, trading or changing live systems without approval, and the other is a broader "work without pausing", the automatic pass keeps both (the first is an exception) and does not flag the pair again. Before, the newer broad note won and the safety rule was removed. The check's model is told the same.

## 0.7.0

- **Contradictions are found and settled automatically.** After each automatic run, and a few minutes after DSH starts, every memory whose notes changed since its last check (or that was never checked) is checked for notes that contradict each other, one model call per memory. What the check finds is settled by rule, with no question to the user. In a project, the project's own note wins over a global one, and the global note stops loading there only. Within one memory, the note confirmed most recently wins, as a later correction replaces an earlier one. Each memory gets one new version for all its pairs.
- The dream report lists what was settled. Settings → Memory shows it under "Settled automatically", with an Undo for each pair that puts the losing note back and keeps the pair from being settled again. Turn it off with `reconcile: false`.

## 0.6.0

- **Memory page** in Settings. Pick global memory or a project (folders mirrored from an SSH host show the host) and see what is loaded into every chat there, the global notes it loads too, the notes kept for search, and its skills. Filter notes, reword one, or forget one. Undo takes back the last change, and every change is a new memory version, so `/dream rollback` takes it back too.
- **Contradictions.** "Check for contradictions" asks the dreaming model, in one call, which loaded notes of a project (and the global notes it loads) tell the agent opposite things. Settle each pair: keep one, keep both, or merge them into one note. A global note that loses is only stopped from loading in that project, and "Load here again" brings it back. A pair kept both is not shown again. Later dreams keep these decisions.
- A global note forgotten on the page is not promoted again, as with `/dream rollback global`.
- `pnpm run smoke` runs the page in a real DSH with a home folder of its own.

## 0.5.3

- **The history import no longer stops at one failed model call.** A call that broke off (for example "Request was aborted") ended the background job while it still counted as running, so it waited for the next restart. It now tries again after 5, 10, 20, then every 30 minutes; `/dream history` shows the error with the time of the next try, and the error goes away once chats are read again.
- A test of the injected memory block no longer depends on today's date.

## 0.5.2

- The check of moved skills also runs when the plugin starts, so a new version's checks apply without waiting for the next dream.

## 0.5.1

- **House rules stay in their project.** A skill that says when to ask the user for approval, or when to commit, push or merge, is no longer moved to every workspace, even when it names nothing of its project: one project's "don't commit unless asked" is wrong for another. The model is told the same.
- **Project names of SSH host folders.** A workspace mirrored from an SSH host (`~/.dsh/remote/<host>/workspaces/home_me_repos_undertow`) is known by the host folder's name (`undertow`), so a skill that names it stays there.
- **Moves checked again.** Before each share check, a skill moved to every workspace that today's checks would have kept goes back to its workspace and stays there; the report lists it under "Back in one workspace". A skill improved since its move is left alone.

## 0.5.0

- **Skills for every workspace** ([#7](https://github.com/natgurlain/dsh-dreaming/issues/7)). After the workspaces are dreamed, each live workspace skill is checked once per version. Code keeps it in its project when it names the project's folder or name, a folder on this computer, or one of the project's own scripts; the model judges the rest. A skill that fits any project moves to global memory with its old versions and a note of where it was learned, and that workspace's dreams still improve it. Skills global memory has, had or repeats stay where they are; skills from temporary folders never move. The report lists the moves under "Now in every workspace", and `/dream skills undo <name>` moves a skill back for good. Turn it off with `shareSkills: false`.
- **Backup with git** ([#9](https://github.com/natgurlain/dsh-dreaming/issues/9)). The memory folder is a git repository: a minute after memory or skills change, and after every automatic dream, what changed is committed, and pushed when `backup.git.remote` is set (empty: local history only). Every changed file passes the redaction dreams use, and one that looks like it holds a secret stays out. `.gitignore` leaves out the working files of dreams, locks, temporary files, caches and this computer's own state. Git never prompts: SSH in batch mode, no signing, no hooks. A failed push is retried with the next backup. The README explains how another computer restores from the remote. Settings: `backup.git.enabled` (on), `backup.git.remote`, `backup.git.branch` (`main`). A copy of another machine's memory is not backed up.
- **Old chats, read once** ([#10](https://github.com/natgurlain/dsh-dreaming/issues/10)). `import.history: true` or `/dream history start` reads every main Claude Code and Codex chat once, newest first, line by line, keeping only what you typed and tool names; subagent chats and temporary folders are skipped. Each automatic dream reads 30 chats, or `/dream history start --all` reads them all in the background (2 at a time, pausing while a conversation is busy, resuming after restarts, merging every 200 chats). Notes carry the date you said them, and old chats never change or remove a note confirmed later; a skill needs two or more old chats. `/dream history` shows progress, rate and expected end, and the report a "History: N of M read" line until "History import finished". On an SSH host, dsh-remote starts it through `history/control.json`; the host only writes proposals and progress, and this computer merges them into the mapped folders. This replaces `import.claudeCode`, `import.codex` and `import.days`, which read recent transcripts with every dream: the first two now start the history import, `days` is ignored.
- A workspace skill and a global skill of the same name are no longer both offered: the workspace's wins.

## 0.4.0

- Skills go live by themselves after code checks, improve in later dreams (old versions kept), and are archived when unused. `/dream learn` makes a skill from a chat.
