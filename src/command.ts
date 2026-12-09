/**
 * `/dream`: the user's controls. Applying, discarding and rolling back live
 * here, not in tools, so only something the user typed can change memory.
 *
 * ```
 * /dream                       recent dreams
 * /dream run [global] [focus…] start a dream (workspace by default)
 * /dream diff <id>             what a dream would change
 * /dream apply <id>            make it the current memory
 * /dream discard <id>          drop it
 * /dream cancel <id>           stop a running dream
 * /dream rollback [global] [v] go back one version (or to version v)
 * /dream memory [global]       what every session currently loads
 * /dream report                the latest automatic dream report
 * /dream now                   run the automatic dream now
 * /dream learn [focus…]        make a skill from this conversation
 * /dream history [status | start [--all] | stop]  the one-time import of old Claude Code and Codex chats
 * /dream skills                the skills of this workspace
 * /dream skills show <name>    read a skill
 * /dream skills undo <name>    take back its last improvement, its move to every workspace, or the skill itself
 * /dream skills restore <name> bring an archived skill back
 * /dream skills pin <name>     never archive it (unpin: undo that)
 * /dream skills approve <name> use a skill that waits or was rejected, and improve it again
 * /dream skills reject <name>  stop using it (it is not drafted again)
 * ```
 *
 * @module @natgurlain/dsh-dreaming/command
 */

import type { AutoDreamer } from './auto.ts'
import type { Dreamer } from './dreamer.ts'
import { renderInjected, storeFor, type MemoryStore } from './store.ts'
import type { SkillState } from './pipeline/skills.ts'
import type { SkillBook } from './skill-book.ts'
import { COPIED_MEMORY, describeDream } from './tools.ts'
import type { HistoryJob } from './history.ts'

export const COMMAND_NAME = 'dream'

const STATE_WORDS: Record<SkillState, string> = { approved: 'in use', staged: 'waiting', archived: 'archived', rejected: 'rejected' }
const SKILL_ACTIONS: readonly string[] = ['show', 'undo', 'restore', 'pin', 'unpin', 'approve', 'reject']
const SKILLS_USAGE = 'Usage: /dream skills [show | undo | restore | pin | unpin | approve | reject] <name>'

type Result = { kind: 'success' | 'error'; text: string }

/** The slice of `ctx.commands` used here. */
export interface CommandRegistryLike {
  register(definition: {
    name: string
    description: string
    input?: { hint: string }
    handler: (invocation: { rawInput: string; agent?: { id: unknown } }) => Promise<Result>
  }): () => void
}

export interface CommandHost {
  dreamer: Dreamer
  store: MemoryStore
  auto?: AutoDreamer
  book: SkillBook
  /** Whether this memory is a copy of another machine's. */
  copied?: () => boolean
  /** Show a desktop notification. */
  notify?: (title: string, message: string) => void
  /** The one-time import of old Claude Code and Codex chats. */
  history?: HistoryJob
  cwdOf(sessionId: string | undefined): Promise<string | undefined>
}

export async function runCommand(host: CommandHost, rawInput: string, sessionId: string | undefined): Promise<Result> {
  const words = rawInput.trim().split(/\s+/).filter((word) => word !== '')
  const [sub = 'status', ...rest] = words
  const ok = (text: string): Result => ({ kind: 'success', text })
  try {
    switch (sub) {
      case 'status':
      case 'list': {
        const records = (await host.store.listDreams()).slice(0, 10)
        return ok(records.length === 0 ? 'No dreams yet. Start one with /dream run.' : records.map(describeDream).join('\n'))
      }
      case 'run': {
        const global = rest[0] === 'global'
        const focus = (global ? rest.slice(1) : rest).join(' ')
        const cwd = global ? undefined : await host.cwdOf(sessionId)
        if (!global && cwd === undefined) return { kind: 'error', text: 'This conversation has no working directory; use /dream run global.' }
        const record = await host.dreamer.start(storeFor(cwd), {
          ...(focus === '' ? {} : { instructions: focus }),
          ...(sessionId === undefined ? {} : { excludeSessionId: sessionId }),
        })
        return ok(`Dream ${record.id} started for ${cwd ?? 'global memory'}. Check it with /dream status; review it with /dream diff ${record.id}.`)
      }
      case 'diff': {
        const id = need(rest[0], 'diff')
        return ok(await host.store.readDiff(id) ?? `Dream ${id} has no diff yet.`)
      }
      case 'apply': {
        const { record, version } = await host.dreamer.apply(need(rest[0], 'apply'))
        return ok(`Applied ${record.id}: ${record.store.cwd ?? 'global memory'} is now v${version}. New sessions load the updated memory; /dream rollback undoes this.`)
      }
      case 'discard': {
        const id = need(rest[0], 'discard')
        await host.store.discard(id)
        return ok(`Discarded ${id}. Its sessions will not be dreamed again unless you pass force.`)
      }
      case 'cancel': {
        const id = need(rest[0], 'cancel')
        return host.dreamer.cancel(id) ? ok(`Canceling ${id}.`) : { kind: 'error', text: `${id} is not running.` }
      }
      case 'rollback': {
        const global = rest[0] === 'global'
        const versionWord = global ? rest[1] : rest[0]
        const version = versionWord === undefined ? undefined : Number.parseInt(versionWord.replace(/^v/, ''), 10)
        if (version !== undefined && !Number.isSafeInteger(version)) return { kind: 'error', text: 'Give the version as a number, like /dream rollback 3.' }
        const cwd = global ? undefined : await host.cwdOf(sessionId)
        const target = await host.dreamer.rollback(storeFor(cwd), version)
        return ok(`${cwd ?? 'Global memory'} is back at v${target}.`)
      }
      case 'memory': {
        const cwd = rest[0] === 'global' ? undefined : await host.cwdOf(sessionId)
        const { version, snapshot } = await host.dreamer.memory(storeFor(cwd).key)
        const injected = renderInjected(snapshot)
        return ok(`${cwd ?? 'Global memory'} v${version}: ${snapshot.notes.length} notes, ${snapshot.wiki.length} wiki pages.\n${injected === '' ? 'Nothing is loaded into every session.' : injected}`)
      }
      case 'report':
        return ok(await host.auto?.latestReport() ?? 'No automatic dream has run yet. Start one with /dream now.')
      case 'now': {
        if (host.auto === undefined) return { kind: 'error', text: 'Automatic dreaming is not set up.' }
        // Never await the run here: a command holds the conversation until it returns.
        if (host.auto.busy) return ok('A dream run is already in progress. Keep working; see /dream status for progress and /dream report when it finishes.')
        void host.auto.runNow()
        return ok('Dreaming started in the background for every workspace with new sessions. Keep working; see /dream status for progress and /dream report when it finishes.')
      }
      case 'learn': {
        if (host.copied?.() === true) return { kind: 'error', text: COPIED_MEMORY }
        if (sessionId === undefined) return { kind: 'error', text: 'Type /dream learn in the conversation the skill should come from.' }
        // Never await the model here: a command holds the conversation until it returns.
        const tell = (message: string): void => { host.notify?.('DSH dreaming', message) }
        host.dreamer.learn(sessionId, await host.cwdOf(sessionId), rest.join(' ')).then(tell, (error: unknown) => tell(`No skill was made: ${error instanceof Error ? error.message : String(error)}`))
        return ok('Making a skill from this conversation in the background. A notification says when it is ready; /dream skills lists it.')
      }
      case 'history': {
        if (host.history === undefined) return { kind: 'error', text: 'The history import is not set up.' }
        const [action = 'status', ...flags] = rest
        if (action === 'status') return ok(await host.history.status())
        if (action === 'stop') return ok(await host.history.stop())
        if (action === 'start') {
          // On an SSH host, only reading is done there; the machine that dreams merges it.
          const source = flags.includes('--host') || host.copied?.() === true ? 'host' as const : undefined
          return ok(await host.history.start({ all: flags.includes('--all'), ...(source === undefined ? {} : { source }) }))
        }
        return { kind: 'error', text: 'Usage: /dream history [status | start [--all] | stop]' }
      }
      case 'skills': {
        const [action = 'list', name] = rest
        const store = storeFor(await host.cwdOf(sessionId))
        const global = storeFor(undefined)
        const own = await host.store.skills(store.key)
        const shared = store.key === global.key ? [] : await host.store.skills(global.key)
        if (action === 'list') {
          const all = [...own.map((skill) => ({ skill, key: store.key })), ...shared.map((skill) => ({ skill, key: global.key }))]
          if (all.length === 0) return ok('No skills yet. Dreams make them from procedures you repeat; /dream learn makes one from this conversation.')
          const lines: string[] = []
          for (const state of ['approved', 'staged', 'archived', 'rejected'] as const) {
            for (const { skill, key } of all.filter((entry) => entry.skill.state === state)) {
              const use = await host.book.use(key, skill.name)
              const facts = [
                STATE_WORDS[state],
                ...((skill.version ?? 1) > 1 ? [`version ${skill.version}`] : []),
                ...(state === 'approved' ? [use.lastUsed === undefined ? 'not used yet' : `last used ${use.lastUsed.slice(0, 10)}`] : []),
                ...(skill.from !== undefined ? [`learned in ${skill.from.cwd}`] : []),
                ...(use.pinned === true ? ['pinned'] : []),
                ...(state === 'approved' && use.locked === true ? ['not improved any more'] : []),
                ...(state === 'staged' && skill.held !== undefined ? [skill.held] : []),
              ]
              lines.push(`${skill.name} (${facts.join(', ')}): ${skill.description}`)
            }
          }
          return ok(`${lines.join('\n')}\n\n${SKILLS_USAGE}`)
        }
        if (!SKILL_ACTIONS.includes(action)) return { kind: 'error', text: SKILLS_USAGE }
        if (name === undefined) return { kind: 'error', text: `Usage: /dream skills ${action} <name>` }
        const inOwn = own.find((skill) => skill.name === name)
        const found = inOwn ?? shared.find((skill) => skill.name === name)
        if (found === undefined) return { kind: 'error', text: `No skill named ${name} for this workspace.` }
        const owner = inOwn === undefined ? global : store
        if (action === 'show') return ok(`[${STATE_WORDS[found.state]}${found.held === undefined ? '' : `: ${found.held}`}]\n${await host.store.readSkill(owner.key, found.state, name) ?? ''}`)
        if (host.copied?.() === true) return { kind: 'error', text: COPIED_MEMORY }
        switch (action) {
          case 'approve':
          case 'restore':
            await host.book.approve(owner, name)
            return ok(`${name} is in use: new sessions in this workspace can load it.`)
          case 'reject':
            await host.book.reject(owner, name)
            return ok(`${name} is no longer used and will not be drafted again.`)
          case 'undo':
            return ok(await host.book.undo(owner, name))
          default:
            await host.book.pin(owner, name, action === 'pin')
            return ok(action === 'pin' ? `${name} is pinned: it is never archived.` : `${name} is no longer pinned: it is archived when it is not used.`)
        }
      }
      default:
        return { kind: 'error', text: 'Usage: /dream [status | report | now | learn [focus] | skills | history | run [global] [focus] | diff <id> | apply <id> | discard <id> | cancel <id> | rollback [global] [version] | memory [global]]' }
    }
  } catch (error) {
    return { kind: 'error', text: error instanceof Error ? error.message : String(error) }
  }
}

function need(id: string | undefined, sub: string): string {
  if (id === undefined) throw new Error(`Usage: /dream ${sub} <dream id>`)
  return id
}

export function registerCommand(commands: CommandRegistryLike | undefined, host: CommandHost): (() => void) | undefined {
  if (typeof commands?.register !== 'function') return undefined
  return commands.register({
    name: COMMAND_NAME,
    description: 'Review and apply dreams: consolidated memory from past sessions',
    input: { hint: 'report | now | learn | skills | status | run | diff <id> | apply <id> | discard <id> | rollback' },
    handler: async (invocation) => runCommand(host, invocation.rawInput, invocation.agent === undefined ? undefined : String(invocation.agent.id)),
  })
}
