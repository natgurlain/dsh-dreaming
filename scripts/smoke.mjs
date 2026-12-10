// The Memory page in a real DSH with a home folder of its own: a project whose
// notes contradict each other and a global note, a model that finds the
// contradictions, and the page settling them.
//
//   pnpm run build && pnpm run smoke
//
// SMOKE_SHOTS=<folder> keeps screenshots; CHROMIUM_PATH names the browser
// (default: the installed Chrome); SMOKE_MEMORY=<folder> shows a copy of that
// memory folder instead of the sample one (nothing is written to it), and
// SMOKE_STORE=<ws-key> which of its memories to open.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { cp, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'

const root = fileURLToPath(new URL('..', import.meta.url))
const cli = join(dirname(createRequire(import.meta.url).resolve('@deepseek-ai/dsh/package.json')), 'lib/bin.js')
await stat(join(root, 'lib/client.js')).catch(() => { throw new Error('run `pnpm run build` first') })

const directory = await mkdtemp(join(tmpdir(), 'dsh-memory-'))
const home = join(directory, 'home')
const workspace = join(directory, 'leitro')
const memory = join(directory, 'memory')
await mkdir(workspace, { recursive: true })
const KEY = 'sk-smoke-0123456789abcdef0123456789abcdef'
const env = { ...process.env, DSH_HOME: home, DSH_TELEMETRY_DISABLED: '1', SMOKE_KEY: KEY }
const real = process.env.SMOKE_MEMORY

const NOW = new Date().toISOString()
const note = (id, text, kind = 'preference', extra = {}) => ({ id, text, kind, trust: 'user', sources: [{ sessionId: `s-${id}`, seqs: [1] }], firstSeen: NOW, lastConfirmed: NOW, ...extra })
async function seed(key, ref, snapshot) {
  const dir = join(memory, 'stores', key)
  await mkdir(join(dir, 'versions', 'v0001'), { recursive: true })
  await writeFile(join(dir, 'store.json'), JSON.stringify(ref))
  await writeFile(join(dir, 'HEAD'), '1\n')
  await writeFile(join(dir, 'versions', 'v0001', 'snapshot.json'), JSON.stringify(snapshot))
}
const project = `ws-${createHash('sha1').update(workspace).digest('hex').slice(0, 12)}`
if (real === undefined) {
  await seed('global', { key: 'global' }, { wiki: [], injected: ['n-g1', 'n-g2'], notes: [
    note('n-g1', 'When the user approves a set of changes, finish them: merge and push to origin.', 'preference', { derivedFrom: [{ store: 'ws-000000000001', note: 'n-1' }, { store: 'ws-000000000002', note: 'n-2' }] }),
    note('n-g2', 'Keep output concise: short verdicts with a few key points.', 'preference', { derivedFrom: [{ store: 'ws-000000000001', note: 'n-3' }] }),
  ] })
  await seed(project, { key: project, cwd: workspace }, { wiki: [], injected: ['n-a', 'n-b', 'n-c', 'n-d'], notes: [
    note('n-a', 'Never commit or push unless the user explicitly asks.'),
    note('n-b', 'For big tasks, draft a plan and wait for the user\'s approval before starting.'),
    note('n-c', 'Once the user has authorized the work, do not pause for approval.'),
    note('n-d', 'Always reply in the language the user writes in.'),
    note('n-e', 'The UI wireframes live in docs/wireframes.', 'fact'),
    note('n-f', 'Run pnpm test:guard before opening a pull request.', 'procedure'),
  ] })
  // One pair the automatic check already settled: the older note lost.
  const lost = note('n-old', 'Ask before running the full test suite.', 'preference', { lastConfirmed: '2026-01-01T00:00:00.000Z' })
  await writeFile(join(memory, 'stores', project, 'settled.json'), JSON.stringify([{ at: NOW, a: 'n-old', b: 'n-f', why: 'Whether to run tests without asking.', kept: 'n-f', keptText: 'Run pnpm test:guard before opening a pull request.', removed: 'n-old', removedText: lost.text, note: lost, wasLoaded: true }]))
} else {
  await cp(real, memory, { recursive: true, filter: (source) => !source.includes('/.git') })
}

const readJson = async (request) => {
  const chunks = []
  for await (const chunk of request) chunks.push(chunk)
  return JSON.parse(Buffer.concat(chunks).toString() || '{}')
}
const textOf = (message) => typeof message?.content === 'string' ? message.content : (message?.content ?? []).map((part) => part?.text ?? '').join('\n')
const stream = (response, content) => {
  const base = { id: `chatcmpl-${randomUUID()}`, object: 'chat.completion.chunk', created: 1, model: 'sample' }
  response.writeHead(200, { 'content-type': 'text/event-stream' })
  response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }] })}\n\n`)
  response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`)
  response.end('data: [DONE]\n\n')
}

const asked = { checks: 0 }
/** Finds the sample's two contradictions; with a real memory, pairs its first loaded note with a global one. */
const model = createServer(async (request, response) => {
  if (request.method === 'GET' && request.url === '/v1/models') {
    response.setHeader('content-type', 'application/json')
    return response.end(JSON.stringify({ object: 'list', data: [{ id: 'sample' }] }))
  }
  const body = await readJson(request)
  const system = (body.messages ?? []).filter(({ role }) => role === 'system' || role === 'developer').map(textOf).join('\n')
  if (system.includes('You check an agent\'s memory for contradictions')) {
    asked.checks += 1
    const ids = textOf(body.messages.find(({ role }) => role === 'user')).split('\n').map((line) => JSON.parse(line).id)
    const sample = ids.includes('n-a') && ids.includes('g:n-g1')
    const conflicts = sample
      ? [{ a: 'n-a', b: 'g:n-g1', why: 'Whether to push finished work without being asked.' }, { a: 'n-b', b: 'n-c', why: 'Whether to stop and wait for approval before big tasks.' }]
      : ids.length >= 2 ? [{ a: ids[0], b: ids.find((id) => id.startsWith('g:')) ?? ids[1], why: 'A sample pair, to see the page with real notes.' }] : []
    return stream(response, JSON.stringify({ conflicts }))
  }
  return stream(response, 'Done.')
})
model.listen(0, '127.0.0.1')
await once(model, 'listening')
const { port } = model.address()

const run = async (args) => {
  const child = spawn(process.execPath, [cli, ...args], { cwd: directory, env, stdio: ['ignore', 'pipe', 'pipe'] })
  let output = ''
  child.stdout.on('data', (data) => { output += data })
  child.stderr.on('data', (data) => { output += data })
  const [code] = await once(child, 'exit')
  assert.equal(code, 0, `dsh ${args.join(' ')}\n${output}`)
}

let host
let log = ''
let browser
const until = async (check, label, timeout = 60_000) => {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (host?.exitCode !== null && host !== undefined) throw new Error(`DSH ended while waiting for ${label}\n${log.slice(-6000)}`)
    const value = await check()
    if (value) return value
    await delay(100)
  }
  throw new Error(`Timed out waiting for ${label}\n${log.slice(-6000)}`)
}

try {
  await run(['plugin', '--profile', 'web', 'add', '-w', `@natgurlain/dsh-dreaming@link:${root.replace(/\/$/u, '')}`])
  const patch = join(directory, 'smoke.patch.yml')
  await writeFile(patch, [
    '- id: agent-default-model', '  config:', '    provider: desk', '    model: sample',
    '- id: llm-pi-ai', '  config:', '    providers:',
    '      desk:', '        displayName: Desk computer', '        api: openai-completions', `        baseURL: http://127.0.0.1:${port}/v1`, '        apiKeyEnv: SMOKE_KEY', '        models:', '          - id: sample', '        retryPolicy:', '          mode: normal', '          maxRetries: 0',
    '- id: dreaming', '  config:', `    root: ${JSON.stringify(memory)}`, '    model: desk/sample', '    auto:', '      enabled: false', '    backup:', '      git:', '        enabled: false', '',
  ].join('\n'))
  host = spawn(process.execPath, [cli, 'web', '--patch', patch, '--no-open', '--port', '0'], { cwd: directory, env, stdio: ['ignore', 'pipe', 'pipe'] })
  host.stdout.on('data', (data) => { log += data })
  host.stderr.on('data', (data) => { log += data })
  const url = await until(() => log.match(/dsh web: (http:\/\/127\.0\.0\.1:\d+\S*)/u)?.[1], 'DSH', 180_000)

  browser = await chromium.launch({ headless: true, ...(process.env.CHROMIUM_PATH === undefined ? { channel: 'chrome' } : { executablePath: process.env.CHROMIUM_PATH }) })
  const shots = process.env.SMOKE_SHOTS
  if (shots !== undefined) await mkdir(shots, { recursive: true })
  for (const scheme of ['light', 'dark']) {
    const context = await browser.newContext({ colorScheme: scheme, viewport: { width: 1180, height: 1300 }, deviceScaleFactor: 2, locale: 'en-US' })
    const page = await context.newPage()
    const problems = []
    page.on('pageerror', (error) => { problems.push(String(error)) })
    await page.goto(url)
    await openMemory(page).catch(async (error) => {
      if (shots !== undefined) await page.screenshot({ path: join(shots, 'stuck.png') })
      throw error
    })
    const section = page.locator('.dshMem')
    await section.waitFor()
    const select = section.locator('select')
    await until(async () => (await select.locator('option').count()) > 1, 'the list of memories')
    const pick = real === undefined ? project : process.env.SMOKE_STORE ?? await select.locator('option').nth(1).getAttribute('value')
    await select.selectOption(pick)
    await until(async () => (await section.getByText('Loaded into every chat here').count()) > 0, 'the project')

    if (scheme === 'light') {
      await section.getByRole('button', { name: 'Check for contradictions' }).click()
      await until(async () => {
        const alert = section.locator('[role=alert]')
        if (await alert.count() > 0) throw new Error(`the page says: ${await alert.innerText()}`)
        return (await section.locator('.dshMemPair').count()) > 0
      }, 'the contradictions', 30_000)
      assert.equal(asked.checks, 1)
      if (real === undefined) assert.equal(await section.locator('.dshMemPair').count(), 2)
    }
    if (shots !== undefined) await page.screenshot({ path: join(shots, `memory-${scheme}.png`), fullPage: true })

    if (scheme === 'dark' && real === undefined) {
      // Undo one automatic settlement: the note is back (an old one, so kept for search).
      await section.getByRole('button', { name: 'Undo', exact: true }).click()
      await until(async () => (await section.getByText('Settled automatically').count()) === 0, 'the automatic settlement to be undone')
      await section.getByPlaceholder('Filter notes').fill('full test suite')
      assert.ok(await section.getByText('Ask before running the full test suite.').isVisible())
      await section.getByPlaceholder('Filter notes').fill('')
      // Keep the project's own commit rule: the global one is no longer loaded here.
      const first = section.locator('.dshMemPair').first()
      await first.getByRole('button', { name: 'Keep this one' }).first().click()
      await until(async () => (await section.locator('.dshMemPair').count()) === 1, 'the first pair to be settled')
      await until(async () => (await section.getByText('not loaded here').count()) === 1, 'the hidden global note')
      // Merge the second pair.
      await section.getByRole('button', { name: 'Merge…' }).click()
      await section.locator('.dshMemPair textarea').fill('Plan big tasks up front, then carry on without waiting for approval.')
      await section.getByRole('button', { name: 'Save merged note' }).click()
      await until(async () => (await section.locator('.dshMemPair').count()) === 0, 'the second pair to be settled')
      assert.ok(await section.getByText('Plan big tasks up front, then carry on without waiting for approval.').isVisible())
      if (shots !== undefined) await page.screenshot({ path: join(shots, 'memory-settled.png'), fullPage: true })
      // Undo takes the merge back.
      await section.getByRole('button', { name: 'Undo last change' }).click()
      await until(async () => (await section.locator('.dshMemPair').count()) === 1, 'the merge to be undone')
    }
    assert.deepEqual(problems, [])
    await context.close()
  }
  console.log(`memory page works${process.env.SMOKE_SHOTS === undefined ? '' : `; screenshots in ${process.env.SMOKE_SHOTS}`}`)
} finally {
  await browser?.close()
  if (host !== undefined && host.exitCode === null) { host.kill('SIGTERM'); await Promise.race([once(host, 'exit'), delay(10_000)]) }
  model.close()
  await rm(directory, { recursive: true, force: true })
}

async function openMemory(page) {
  const notice = page.getByRole('button', { name: 'Continue', exact: true })
  const more = page.getByText('More', { exact: true }).last()
  await more.waitFor({ timeout: 60_000 })
  // A new home shows DSH's preview notice first.
  await notice.click({ timeout: 5_000 }).catch(() => undefined)
  await more.click()
  await page.getByText('Settings', { exact: true }).last().click({ timeout: 10_000 })
  await page.getByText('Memory', { exact: true }).first().click({ timeout: 10_000 })
}
