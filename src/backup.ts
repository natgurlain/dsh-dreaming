/**
 * Backup: the memory folder is a git repository. After changes (a dream
 * applied, a rollback, a skill that changed) what changed is committed, and
 * pushed when a remote is set, so memory has a history and another computer
 * can start from it.
 *
 * Nothing that looks like a secret is committed: every changed file passes
 * the same redaction dreams use, and one it would change stays out of the
 * commit (and is logged). The working files of dreams, locks, temporary files,
 * caches and this machine's own state are ignored. Git never asks anything:
 * no terminal prompts, SSH in batch mode, no commit signing.
 *
 * @module @natgurlain/dsh-dreaming/backup
 */

import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { ensureDir, readText, writePrivate } from './files.ts'
import { redact } from './pipeline/redact.ts'

export interface BackupSettings {
  enabled: boolean
  /** Where to push; empty for local history only. */
  remote: string
  branch: string
}

export const GITIGNORE = `# Written by dsh-dreaming: what the memory backup leaves out.
# The working files of dreams (transcript extracts, quarantined candidates).
dreams/
# Temporary files, locks and caches.
*.tmp
*.lock
*.sync-tmp/
*.sync-old/
cache/
.DS_Store
# This computer's own state.
auto.json
claude-code-export.json
`

/** Files larger than this are not read for the secret check, and not committed. */
const MAX_CHECKED_BYTES = 20 * 1024 * 1024

export interface BackupResult {
  commit?: string
  pushed?: boolean
  /** Files left out because they look like they hold a secret, or are too large. */
  left: string[]
  error?: string
}

type Git = (args: readonly string[], options?: { timeoutMs?: number }) => Promise<string>

export function gitIn(root: string, program = 'git'): Git {
  return (args, options = {}) => new Promise((resolve, reject) => {
    execFile(program, [...args], {
      cwd: root,
      timeout: options.timeoutMs ?? 60_000,
      maxBuffer: 64 * 1024 * 1024,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0',
        GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? 'ssh -o BatchMode=yes -o ConnectTimeout=20',
        GIT_OPTIONAL_LOCKS: '0',
      },
    }, (error, stdout, stderr) => {
      if (error !== null) reject(new Error(`git ${args[0] ?? ''}: ${(stderr || error.message).trim().split('\n').slice(-3).join(' ')}`))
      else resolve(stdout)
    })
  })
}

/** Commit what changed in `root`, and push it when a remote is set. */
export async function backUp(root: string, settings: BackupSettings, message: string, git: Git = gitIn(root)): Promise<BackupResult> {
  const result: BackupResult = { left: [] }
  await ensureDir(root)
  if (!existsSync(join(root, '.git'))) await git(['init', '-q', '-b', settings.branch])
  if (await readText(join(root, '.gitignore')) === undefined) await writePrivate(join(root, '.gitignore'), GITIGNORE)
  if (settings.remote !== '') {
    const current = await git(['remote', 'get-url', 'origin']).then((url) => url.trim(), () => undefined)
    if (current === undefined) await git(['remote', 'add', 'origin', settings.remote])
    else if (current !== settings.remote) await git(['remote', 'set-url', 'origin', settings.remote])
  }
  await git(['add', '-A'])
  const staged = (await git(['diff', '--cached', '--name-only', '--diff-filter=AM', '-z'])).split('\0').filter((path) => path !== '')
  for (const path of staged) {
    const full = join(root, path)
    const info = await stat(full).catch(() => undefined)
    const looksSecret = info === undefined || info.size > MAX_CHECKED_BYTES || ((text) => redact(text) !== text)(await readFile(full, 'utf8'))
    if (looksSecret) result.left.push(path)
  }
  // Back to what was committed before (or out of the commit, for a new file).
  for (let i = 0; i < result.left.length; i += 100) await git(['reset', '-q', '--', ...result.left.slice(i, i + 100)])
  const changed = (await git(['diff', '--cached', '--name-only'])).trim() !== ''
  if (changed) {
    const identity = await git(['config', 'user.email']).then((email) => email.trim() !== '', () => false)
    await git([...(identity ? [] : ['-c', 'user.name=dsh-dreaming', '-c', 'user.email=dsh-dreaming@localhost']), '-c', 'commit.gpgsign=false', 'commit', '-q', '--no-verify', '-m', message])
    result.commit = (await git(['rev-parse', '--short', 'HEAD'])).trim()
  }
  if (settings.remote !== '') {
    const hasCommits = await git(['rev-parse', '--verify', '-q', 'HEAD']).then(() => true, () => false)
    const ahead = hasCommits && (changed || await git(['rev-list', '--count', `origin/${settings.branch}..HEAD`]).then((count) => count.trim() !== '0', () => true))
    if (ahead) {
      try {
        await git(['push', '-q', 'origin', `HEAD:refs/heads/${settings.branch}`], { timeoutMs: 180_000 })
        // Remember what the remote has, for the next check.
        await git(['update-ref', `refs/remotes/origin/${settings.branch}`, 'HEAD'])
        result.pushed = true
      } catch (error) {
        result.pushed = false
        result.error = error instanceof Error ? error.message : String(error)
      }
    }
  }
  return result
}

/** Runs {@link backUp} a while after the last change, one at a time. */
export class GitBackup {
  private timer: NodeJS.Timeout | undefined
  private running: Promise<unknown> = Promise.resolve()
  private stopped = false
  private disabled = false

  constructor(
    private readonly root: string,
    private readonly settings: BackupSettings,
    private readonly log: (message: string) => void,
    private readonly skip: () => boolean = () => false,
    private readonly delayMs = 60_000,
    private readonly git: Git = gitIn(root),
  ) {}

  /** Back up a while after this, unless another change comes first. */
  schedule(): void {
    if (!this.settings.enabled || this.stopped || this.disabled) return
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.now()
    }, this.delayMs)
    this.timer.unref?.()
  }

  /** Back up now (after the waiting ones). */
  now(message = 'Memory changed'): Promise<BackupResult | undefined> {
    const next = this.running.then(async () => {
      if (!this.settings.enabled || this.stopped || this.disabled || this.skip()) return undefined
      try {
        const result = await backUp(this.root, this.settings, `${message} (${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC)`, this.git)
        if (result.left.length > 0) this.log(`backup left out ${result.left.length} file${result.left.length === 1 ? '' : 's'} that may hold a secret: ${result.left.slice(0, 5).join(', ')}`)
        if (result.error !== undefined) this.log(`backup was committed but not pushed: ${result.error}`)
        return result
      } catch (error) {
        const text = error instanceof Error ? error.message : String(error)
        // Without git there is nothing to retry.
        if (/ENOENT/.test(text)) this.disabled = true
        this.log(`backup failed: ${text}`)
        return { left: [], error: text }
      }
    })
    this.running = next.catch(() => undefined)
    return next
  }

  async stop(): Promise<void> {
    this.stopped = true
    if (this.timer !== undefined) clearTimeout(this.timer)
    await this.running
  }
}
