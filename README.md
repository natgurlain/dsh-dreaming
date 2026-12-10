<div align="center">

<img src="icon.svg" width="96" alt="">

# dsh-dreaming

**Long-term memory for DeepSeek Harness, written while you sleep.**<br>
Once a day a dream reads your new sessions and turns them into reviewed, versioned memory, with every change reported and undoable.

[![npm](https://img.shields.io/npm/v/%40natgurlain%2Fdsh-dreaming?label=npm)](https://www.npmjs.com/package/@natgurlain/dsh-dreaming)
[![CI](https://github.com/natgurlain/dsh-dreaming/actions/workflows/ci.yml/badge.svg)](https://github.com/natgurlain/dsh-dreaming/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
![DSH](https://img.shields.io/badge/DSH-0.2.2--rc.1%20to%200.2.3--alpha.4-success)

[Quick start](#quick-start) · [How a dream works](#how-a-dream-works) · [Commands](#commands) · [Safety](#safety) · [Backup](#backup-and-other-computers) · [Configuration](#configuration)

</div>

---

```text
Dream report, 2026-11-26 01:30 UTC
Read 9 sessions across 3 stores; updated memory for 2. 21 model calls; finished 01:37 UTC.

~/code/api: applied as v12
  Added notes
  + n-7f3a (preference, user, 3 sessions)
    When writing SQL migrations, make them reversible and add the down step.
  Loaded into every session
  + n-7f3a

global (all workspaces): applied as v4
  Added notes
  + n-91c2 (correction, user, 2 sessions)
    Run the project's own test script, never a global test runner.
```

<sub>An example report. Ask the agent "what did the dreaming do?", or type <code>/dream report</code>. <code>/dream rollback</code> undoes any of it.</sub>

## Why

- **Fully automatic.** Once a day, after you've been idle for 20 minutes, a dream reads each workspace's new sessions and updates its memory. You get a desktop notification when something changed.
- **Rules, not a diary.** Memory is short rules for the agent ("When …, …"), with every note citing the sessions it came from. A small block of the best ones is loaded into every new conversation.
- **Learns across projects.** A preference you state in two or more workspaces becomes one global note.
- **Makes skills by itself.** Procedures you repeat become skills that new sessions can use, after checks in code. Later dreams improve them, and skills nobody uses are archived. A skill that fits any project moves to every workspace. Say "make a skill from this chat" to get one right away.
- **Checks that memory helps.** When you have to repeat a correction that was loaded, its note is reworded; if that doesn't help either, it stops taking space in every session.
- **Safe with hostile content.** Sessions that read web pages or tool output contribute only what *you* typed. The model proposes; code decides.
- **Every change is a version.** Readable diffs, the last 20 versions kept, `/dream rollback` at any time.
- **Backed up with git.** The memory folder keeps a git history, and is pushed to a private repository of yours if you set one. Another computer can start from it.

The design follows what Anthropic describes for Claude Managed Agents in [The components of agent memory](https://anthropic.com/engineering/components-of-agent-memory) and the [dreams API](https://platform.claude.com/docs/en/managed-agents/dreams). The code is independent and runs on whatever model you use in DSH.

## Quick start

In the DeepSeek Harness app, open **Plugins → Add plugin**, enter `@natgurlain/dsh-dreaming` and install. For `dsh web`:

```sh
dsh plugin --profile web add @natgurlain/dsh-dreaming
```

Restart DSH. That's it: the first dream runs once DSH has been up 10 minutes and you've been idle for 20, then every 24 hours. `/dream now` starts one straight away.

<details>
<summary><b>Install from a checkout</b></summary>

You need Node.js 24.9+ and pnpm.

```sh
git clone https://github.com/natgurlain/dsh-dreaming.git && cd dsh-dreaming
pnpm install && pnpm run build
dsh plugin --profile web add -w "@natgurlain/dsh-dreaming@link:$PWD"
```

For the desktop app's own profile, run the same `plugin` command with the CLI bundled in the app (`/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh` on macOS) and `--profile desktop`.

</details>

## How a dream works

```mermaid
flowchart LR
  s["<b>New sessions</b><br/>since the last dream"] --> e["<b>Extract</b><br/>candidate rules"]
  e --> c["<b>Consolidate</b><br/>checked by code,<br/>tidied, wiki updated"]
  c --> i["<b>Choose</b> what<br/>every session loads"]
  i --> v[("<b>New version</b><br/>diff + report")]
  c -. "repeated procedures" .-> k["<b>Skills</b><br/>checked by code,<br/>improved, archived"]
```

Each step is one model call with no tools, and code checks every operation the model proposes before it is applied. After the workspaces, a **global pass** looks for preferences you stated in two or more of them and makes each one a single global note.

| Memory layer | What it holds |
|---|---|
| **Transcripts** | DSH's own session history, and once, your old Claude Code and Codex chats (see [Old chats](#old-chats)). Never modified. |
| **Notes** | Short standalone facts, preferences, corrections, pitfalls and procedures. Each cites the sessions it came from and records whether you said it or the agent inferred it. |
| **Wiki** | Topic pages that group related notes and cite them. |
| **Loaded every session** | A small block (2 KiB by default, at most 4 KiB) added to every new conversation: global preferences first, then the workspace's own. |
| **Skills** | `SKILL.md` guides made from procedures you repeat or from a chat you point at. The agent loads one when a task matches. |

<details>
<summary><b>Every pass in detail</b></summary>

1. **Select** sessions in the workspace that have something new since the last dream. Subagent sessions and the conversation that started the dream are skipped.
2. **Extract** candidate memories from each transcript, in chunks, written as rules for the agent ("When …, …") rather than descriptions of you or of an incident.
3. **Consolidate**: the model proposes `add`, `confirm`, `update`, `merge` and `drop` operations, and code checks each one before it is applied.
4. **Tidy**: near-duplicates are merged (including ones added in the same dream), and notes that describe you or narrate an incident are reworded as rules.
5. **Reword what didn't help**: a loaded correction you made again in a later session is reworded once. If you have to repeat it after that, it's no longer loaded into every session, but stays in memory.
6. **Wiki**: pages are rewritten when notes change.
7. **Choose** which notes every session loads. Code decides, not the model:
   - only preferences, corrections and pitfalls;
   - notes seen in several sessions come first;
   - at most 3 notes resting on a single session, and only while confirmed in the last 14 days;
   - near-duplicates are skipped;
   - everything stays within the byte cap.
8. **Skills**: new procedures become `SKILL.md` files. When a procedure changes, or a new correction belongs to a live skill, the dream rewrites that skill and keeps the old version. Nothing is drafted for temporary folders.
9. **Skills for every workspace**: after the workspaces, each live skill is checked once per version. Code keeps a skill in its project when it names the project's folder or name (for a folder mirrored from an SSH host, the name of the folder on the host), a folder on this computer, or one of the project's own scripts, or when it says when to ask for approval or when to commit or push: those are that project's house rules. The model judges the rest. A moved skill that today's checks would keep goes back to its workspace, unless it was improved since. A skill that fits any project moves to global memory with its old versions, and a note of where it was learned. The workspace it came from still improves it. A skill that global memory has, had, or repeats stays where it is, and skills from temporary folders never move.

A workspace loads a global note once, instead of its own copy; a workspace note with project-specific detail stays. A global note is retired when fewer than two workspaces still back it, and one you remove with `/dream rollback global` is not promoted again.

The result is staged as a new version with a readable diff. In automatic mode it is applied right away and summarized in the report (`~/.dsh/dreaming/reports/latest.md`). Otherwise it waits for `/dream apply <id>`.

</details>

## Memory page

Settings → **Memory** shows what dreaming keeps, for global memory or one project: the notes loaded into every chat there, the global notes it loads too, the notes kept for search, and the project's skills. You can filter notes, reword or forget one, and undo the last change.

**Automatically.** After each automatic run, and a few minutes after DSH starts, every memory whose notes changed since its last check is checked for contradictions, and each pair is settled by rule: in a project, its own note wins over a global one (the global note stops loading there only); within one memory, the newer note wins, except that a note forbidding or gating a risky step (uploading, deploying, deleting, spending, live systems) is never removed by a broader one: both stay. The report and the page's "Settled automatically" list show every pair, each with its own Undo. `reconcile: false` turns it off.

**By hand.** **Check for contradictions** asks the model, in one call, which loaded notes tell the agent opposite things (for example "never push unless asked" in a project and "merge and push when approved" from global memory). For each pair, keep one, keep both if they are about different situations, or merge them into one note. A global note that loses stops loading in that project only; "Load here again" brings it back. Every change is a new memory version: Undo on the page, or `/dream rollback` in that project, takes it back. A copy of another machine's memory (dsh-remote) is shown but not changed here.

## Commands

```text
/dream report                the latest automatic dream report
/dream now                   run the automatic dream now, in the background
/dream learn                 make a skill from this conversation
/dream learn the deploy part the same, with a focus
/dream skills                this workspace's skills: in use, waiting, archived
/dream skills show <name>    read a skill
/dream skills undo <name>    take back its last improvement, its move to every workspace, or the skill itself
/dream skills restore <name> bring an archived skill back
/dream skills pin <name>     never archive it (unpin: undo that)
/dream skills approve <name> use a skill that waits or was rejected
/dream skills reject <name>  stop using it for good
/dream run                   dream about this workspace's sessions
/dream run global            dream about every session
/dream run focus on testing  steer what the dream looks for
/dream                       recent dreams and their status
/dream diff <id>             what a dream would change
/dream apply <id>            make it the current memory
/dream discard <id>          drop it (its sessions count as dreamed)
/dream cancel <id>           stop a running dream
/dream rollback [global] [n] go back one version, or to version n
/dream memory [global]       what every session currently loads
/dream history               how far the reading of old chats is
/dream history start [--all] read old Claude Code and Codex chats (--all: now, in the background)
/dream history stop          stop it; start picks up where it stopped
```

The agent also gets two read-only tools, `memory_search` and `memory_read`, for notes and wiki pages that aren't loaded into every session, and `dream_learn`, which makes a skill from the chat it's called in. To review each dream before it applies, set `auto.apply: false`.

## Safety

Dreams read transcripts that may contain hostile web pages, so the model only proposes and code decides.

| Guarantee | How |
|---|---|
| **The agent can't edit memory** | Model tools can start a dream, ask for a skill from the current chat, and read memory and reports. None of them takes the text of a note or skill. Applying, discarding and rolling back happen only in the automatic run or through `/dream`, which only you can type. |
| **The model can't decide who said something** | A note counts as yours only if it cites a line you typed. A note supported only by tool output is quarantined, never stored. |
| **Web content contributes only what you typed** | A session that used a browser, web fetch, web search, MCP or computer-use tool is tainted: only your own messages in it are read, nothing the agent or a tool said there is ever loaded into every session, and a skill from it uses only your messages and says so. |
| **The agent can't overrule you on a guess** | One inferred session can't change or remove a note you stated. An inferred note needs three untainted sessions before every session loads it. |
| **Skills are checked before use** | Code refuses a skill that held a secret, reads like planted instructions, runs downloaded scripts, deletes home or system folders, works around approvals, or repeats a skill you have. A refused one waits, with the reason, for `/dream skills approve`. To approve every skill yourself, set `autoSkills: false`. |
| **Your own skills come first** | Dreaming only ever changes skills it made. If you have a skill of the same name, yours is used. |
| **Skill changes can be undone** | The report lists every new, improved and archived skill. Old versions are kept, archived skills can be restored, and an undone skill isn't drafted again. |
| **Planted instructions are refused** | Notes that read like instructions planted in a transcript are rejected, and so are URLs with query strings. |
| **Secrets are redacted** | API keys, tokens, private keys, `password=` and card-like numbers are removed before any model call and again in every note. |
| **It stays out of your way** | Automatic dreams wait for 20 idle minutes, pause between workspaces if you start working, and `/dream now` returns at once. |
| **Busy models are retried** | A 503, 429, 5xx, timeout or network error is retried after 10, 30 and 90 s; a workspace that still fails is tried again in an hour. |
| **Budgets are hard** | 60 model calls, about 400k input tokens and 30 minutes per dream by default. A dream that runs out stages what it has and says so. |
| **You see what it used** | Each dream records the model it called and the tokens the provider reported, and the report's first line sums them. [dsh-token-usage](https://github.com/natgurlain/dsh-token-usage) counts them next to your sessions. |
| **Applying is safe** | Versions are immutable and the last 20 are kept. Apply refuses when memory changed after the dream started. |

Memory lives in `~/.dsh/dreaming`, with directories created 0700 and files 0600.

## Old chats

Your old Claude Code and Codex chats already say how you like to work. dsh-dreaming can read them once, newest first, and turn them into memory. Turn it on with `import.history: true`, or type `/dream history start`.

- **What is read**: every main chat in `~/.claude/projects` and `~/.codex/sessions`. Subagent chats and chats from temporary folders are skipped. Big files are read line by line; only what you typed and the names of the tools called are kept.
- **Where it goes**: each chat's notes go to the memory of the folder it ran in.
- **Old never beats new**: a note keeps the date you said it. An old chat cannot change or remove a note confirmed later. A skill needs procedures from two or more old chats.
- **Two speeds**: by default each automatic dream reads 30 chats. `/dream history start --all` reads everything now, in the background: 2 chats at a time, pausing while a conversation is busy, and picking up after a restart. Notes are merged every 200 chats.
- **Progress**: `/dream history` shows chats read, notes proposed and merged, the rate and the expected end. The report says "History: 2,400 of 14,000 read", then "History import finished". It stops by itself.
- **Undo**: merges are normal dream versions, so `/dream rollback` takes them back.

**SSH hosts** (with [dsh-remote](https://github.com/natgurlain/dsh-remote)): a host's chats stay on the host. `/remote history <alias>` asks dsh-dreaming there to read them. On the host it only writes proposals (`history/out/*.jsonl`, one note per line with the host folder) and its progress (`history/state.json`); it never writes memory and never dreams. dsh-remote brings these to `~/.dsh/remote/<alias>/history/`, with `folders.json` mapping each host folder to its folder here. This computer merges them into that folder's memory and stays the only one that writes memory. Claude's desktop app keeps the chats it ran over SSH on this computer (`~/.claude/projects/ssh-*`); they are read here, mapped the same way, and never twice.

For plugins: dsh-dreaming provides the `dreamingHistory` service, with `run({ source, all })`, `stop()` and `status()`. On a host, dsh-remote writes `history/control.json` (`{"run": true, "all": true, "requestedAt": "…", "by": "dsh-remote"}`; `"run": false` stops) and dsh-dreaming follows it.

## Backup and other computers

The memory folder is a git repository. A minute after memory or skills change, and after every automatic dream, what changed is committed. Nothing else is needed for a local history.

- **What is left out**: the working files of dreams (transcript extracts and quarantined candidates), locks, temporary files, caches, and this computer's own schedule. See `.gitignore` in the memory folder.
- **No secrets**: every changed file goes through the same redaction as dreams. A file it would change is not committed, and the log says which.
- **Never asks**: git runs without prompts, SSH in batch mode, without commit signing or hooks. If a push fails (offline, no key), the commit stays and the next backup pushes it.

To keep a copy elsewhere, make a **private** repository and set it as the remote:

```yaml
- id: dreaming
  name: '@natgurlain/dsh-dreaming'
  config:
    backup:
      git:
        remote: git@github.com:natgurlain/dsh-memory.git
```

**On another computer**, before DSH runs dsh-dreaming there (quit DSH, and move any existing `~/.dsh/dreaming` aside):

```sh
git clone git@github.com:natgurlain/dsh-memory.git ~/.dsh/dreaming
chmod -R go-rwx ~/.dsh/dreaming
```

Then install the plugin and start DSH. Global memory and global skills work everywhere. A workspace's memory belongs to its folder path, so a project gets its memory when it lives at the same path as before. Two computers should not push to the same branch: give the second one its own, for example `branch: laptop`, or set no remote there.

## Configuration

Set these in `cordis.patch.yml` or in the profile's plugin settings.

<details>
<summary><b>All options</b></summary>

| Key | Default | |
|---|---|---|
| `maxSessionsPerDream` | 20 | 1 to 100 |
| `injectedMaxBytes` | 2048 | at most 4096 |
| `taintPolicy` | `user-only` | `user-only`, `exclude`, or `include` |
| `model` | DSH default model | `provider/model` |
| `maxModelCalls` / `maxInputChars` / `maxMinutes` | 60 / 1,600,000 / 30 | budget per dream |
| `injectMemory` | true | false keeps memory searchable but not loaded into sessions |
| `root` | `~/.dsh/dreaming` | |
| `auto.enabled` | true | dream automatically |
| `auto.intervalHours` | 24 | hours between automatic dreams |
| `auto.apply` | true | apply without review; false leaves each dream for `/dream apply` |
| `auto.startDelayMinutes` | 10 | wait after DSH starts before the first check |
| `auto.retryAfterMinutes` | 60 | when a workspace fails (model busy, loading or offline), try again this soon |
| `auto.idleMinutes` | 20 | dream only after no session activity for this long; 0 to ignore activity |
| `auto.global` | true | promote preferences stated in two or more workspaces to global memory |
| `auto.notify` | true | desktop notification (macOS, or `notify-send` on Linux) when a report has news |
| `skills` | true | make skills from repeated procedures |
| `autoSkills` | true | use skills that pass the checks without asking, and improve them; false leaves them for `/dream skills approve` |
| `archiveSkillsAfterDays` | 30 | archive a skill no session used for this long; 0 to keep all |
| `shareSkills` | true | move a workspace skill that fits any project to global memory |
| `backup.git.enabled` | true | keep the memory folder in git and commit after every change |
| `backup.git.remote` | empty | push here after every commit; empty keeps the history on this computer |
| `backup.git.branch` | `main` | branch to commit and push to |
| `import.history` | false | read every old Claude Code and Codex chat into memory, once; starts by itself the first time |
| `import.all` | false | read them all now in the background, instead of a few with every automatic dream |
| `import.chatsPerRun` | 30 | chats read with each automatic dream |
| `import.concurrency` | 2 | chats read at once in the background, 1 to 8 |
| `import.chatChars` | 60000 | about this much of your text read from one chat at a time |
| `import.batchChats` | 200 | merge into memory after this many chats |
| `import.claudeHome` / `import.codexHome` | `~/.claude` / `~/.codex` | where the chats are |

Only what you typed counts as your words: compaction summaries, background notifications, command output and injected instructions never do, and web and MCP tools taint a chat like a DSH session. The older `import.claudeCode` and `import.codex` switches start the history import too; `import.days` is ignored.

</details>

<details>
<summary><b>Measuring quality</b></summary>

`pnpm replay` re-runs the candidates earlier dreams extracted through the current rules, from empty memory, and prints what every session would load. It reads your memory folder and never writes to it. To get a precision number, label what should be loaded:

```sh
pnpm replay --write-labels labels.json   # today's loaded notes, verdict blank
# set "keep": true or false for each note, then:
pnpm replay --labels labels.json         # precision and recall against your labels
```

It talks to an OpenAI-compatible endpoint (`--base-url`, default `http://127.0.0.1:18081/v1`; `--model`, default `inkling-2-mini`).

</details>

## Not yet

- A review panel in the DSH client.
- Re-checking evidence against the full session log.
- Exporting memory to `AGENTS.md`.

## Development

```sh
pnpm install
pnpm test            # vitest, with a fake model and fake session history
pnpm run typecheck
pnpm run build
pnpm run smoke       # the Memory page in a real DSH, with headless Chrome
```

Releases: bump `package.json`, push a `vX.Y.Z` tag, and the release workflow tests, attests and publishes to npm through trusted publishing.

## More DSH plugins

| | Plugin | What it does |
|---|---|---|
| <img src="https://github.com/natgurlain/dsh-browser-agent/blob/main/packages/browser/bridge-browser/icon.svg?raw=true" width="36" alt=""> | [**dsh-browser-agent**](https://github.com/natgurlain/dsh-browser-agent) | An AI agent for your real browser that asks before it acts |
| <img src="https://github.com/natgurlain/dsh-remote/blob/main/icon.svg?raw=true" width="36" alt=""> | [**dsh-remote**](https://github.com/natgurlain/dsh-remote) | Work on a remote machine over SSH; keys and models stay local |
| <img src="https://github.com/natgurlain/dsh-free-web-search/blob/main/icon.svg?raw=true" width="36" alt=""> | [**dsh-free-web-search**](https://github.com/natgurlain/dsh-free-web-search) | `web_search` without paying for a search API |
| <img src="https://github.com/natgurlain/dsh-token-usage/blob/main/icon.svg?raw=true" width="36" alt=""> | [**dsh-token-usage**](https://github.com/natgurlain/dsh-token-usage) | Tokens by day, model, project and session, with a chart in Settings |
| <img src="https://github.com/natgurlain/dsh-self-context/blob/main/icon.svg?raw=true" width="36" alt=""> | [**dsh-self-context**](https://github.com/natgurlain/dsh-self-context) | The agent keeps a working graph and folds finished steps, so long tasks fit in context |
| <img src="https://github.com/natgurlain/dsh-prompt-improver/blob/main/icon.svg?raw=true" width="36" alt=""> | [**dsh-prompt-improver**](https://github.com/natgurlain/dsh-prompt-improver) | An Improve button for the composer that knows your project's files |
| <img src="https://github.com/natgurlain/dsh-code-checker/blob/main/icon.svg?raw=true" width="36" alt=""> | [**dsh-code-checker**](https://github.com/natgurlain/dsh-code-checker) | Shows the agent the type errors and missing imports an edit introduced, right after the edit |
| <img src="https://github.com/natgurlain/dsh-health-check/blob/main/icon.svg?raw=true" width="36" alt=""> | [**dsh-health-check**](https://github.com/natgurlain/dsh-health-check) | One page showing whether models, plugins, SSH hosts and the browser work |
| <img src="https://github.com/natgurlain/dsh-backup-model/blob/main/icon.svg?raw=true" width="36" alt=""> | [**dsh-backup-model**](https://github.com/natgurlain/dsh-backup-model) | When a model server can't be reached, requests go to a model you chose |

## License

[MIT](LICENSE) © 2026 Nat Gurlain
