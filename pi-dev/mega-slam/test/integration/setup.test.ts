// The setup of a run on the Pi and pi-subagents of the releases, a terminal Pi in the
// RPC mode with the provider stub: MS_PI_ROOT and MS_SUBAGENTS_ROOT name the installed
// packages, scripts/integration.sh sets them.
// cspell:ignore subagents
import assert from 'node:assert/strict'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync } from 'node:fs'
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { initRepo, tempDir } from '../helpers.ts'
import { SETUP } from './fixtures/stub-provider.ts'
const PACKAGE = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const PROVIDER = join(PACKAGE, 'test', 'integration', 'fixtures', 'stub-provider.ts')
function required (name: string): string {
  const value = process.env[name]
  if (value === undefined || value === '') throw new Error(`${name} is not set`)
  return value
}
type Probe<T> = () => Promise<T | undefined> | T | undefined
interface SavedState {
  setup: unknown
  worktree: { wtDir: string }
  sessionModel: string
}
async function waitFor<T> (
  what: string, probe: Probe<T>, timeoutMs = 120_000
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await probe()
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
}
async function lines (path: string): Promise<Array<Record<string, unknown>>> {
  if (!existsSync(path)) return []
  return (await readFile(path, 'utf8')).split('\n').filter((line) => line !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>)
}
// A terminal Pi in the RPC mode: commands as JSON lines on stdin, events on stdout.
class Terminal {
  readonly records: Array<Record<string, unknown>> = []
  private readonly child: ChildProcessWithoutNullStreams
  private buffer = ''
  private sequence = 0
  constructor (piRoot: string, cwd: string, env: NodeJS.ProcessEnv, log: string) {
    const cli = join(piRoot, 'dist', 'cli.js')
    this.child = spawn(process.execPath, [cli, '--mode', 'rpc'], { cwd, env })
    this.child.stderr.on('data', (chunk: Buffer) => { void appendFile(log, chunk) })
    this.child.stdout.on('data', (chunk: Buffer) => {
      this.buffer += chunk.toString('utf8')
      for (let at = this.buffer.indexOf('\n'); at >= 0; at = this.buffer.indexOf('\n')) {
        const line = this.buffer.slice(0, at).replace(/\r$/, '')
        this.buffer = this.buffer.slice(at + 1)
        try {
          this.records.push(JSON.parse(line) as Record<string, unknown>)
        } catch {
          // Not a record of the protocol.
        }
      }
    })
  }

  send (body: Record<string, unknown>): string {
    const id = `c${String(++this.sequence)}`
    this.child.stdin.write(`${JSON.stringify({ id, ...body })}\n`)
    return id
  }

  async command (body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const id = this.send(body)
    return await waitFor(`response ${id}`, () =>
      this.records.find((record) => record.type === 'response' && record.id === id))
  }

  async stop (): Promise<void> {
    if (this.child.exitCode !== null) return
    this.child.kill('SIGTERM')
    await new Promise((resolve) => { this.child.once('exit', resolve) })
  }
}
void test('a run is set up with a moderator corrected in its own session', async () => {
  const piRoot = required('MS_PI_ROOT')
  const subagentsRoot = required('MS_SUBAGENTS_ROOT')
  const root = await tempDir()
  const agentDir = join(root, 'agent')
  await mkdir(agentDir, { recursive: true })
  const work = await initRepo(join(root, 'work'))
  const specs = await initRepo(join(root, 'specs'))
  const plan = join(root, 'plans', 'mega-slam', '_plans', '20990101-10-demo-run.md')
  await mkdir(dirname(plan), { recursive: true })
  await writeFile(plan, '# Demo\n\nA demo run.\n')
  const audit = join(root, 'audit.jsonl')
  await writeFile(join(agentDir, 'settings.json'), JSON.stringify({
    defaultProvider: 'fixture',
    defaultModel: 'lead',
    compaction: { enabled: false },
    retry: { enabled: false },
    packages: [subagentsRoot, PACKAGE],
    extensions: [PROVIDER]
  }))
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: join(root, 'home'),
    PI_CODING_AGENT_DIR: agentDir,
    PI_CODING_AGENT_SESSION_DIR: join(root, 'sessions'),
    PI_OFFLINE: '1',
    PI_TELEMETRY: '0',
    SPECS_REPO: specs,
    WT_ROOT: join(root, 'worktrees'),
    STUB_AUDIT: audit
  }
  const terminal = new Terminal(piRoot, work, env, join(root, 'pi.log'))
  try {
    await waitFor('the terminal Pi', async () => {
      const state = await terminal.command({ type: 'get_state' }).catch(() => undefined)
      return state?.success === true ? state : undefined
    })
    const message = `/mega-slam ${plan}`
    const started = await terminal.command({ type: 'prompt', message })
    assert.equal(started.success, true)
    const form = await waitFor('the setup form', () => terminal.records.find((record) =>
      record.type === 'extension_ui_request' && record.method === 'select' &&
      String(record.title).startsWith('Настройка прогона')))
    terminal.send({ type: 'extension_ui_response', id: form.id, value: 'Подтвердить' })
    // createRunDir names the run <parent>/<project>/<topic>/<day>-01-<slug>.
    const day = new Date()
    const stamp = [day.getFullYear(), day.getMonth() + 1, day.getDate()]
      .map((part) => String(part).padStart(2, '0')).join('')
    const run = `${stamp}-01-demo-run`
    const runDir = join(specs, basename(root), 'work', 'mega-slam', run)
    const statePath = join(runDir, 'state.json')
    await waitFor('the setup of the run', async () => {
      if (!existsSync(statePath)) return undefined
      const current = JSON.parse(await readFile(statePath, 'utf8')) as {
        stage?: { id: string }
      }
      return current.stage?.id === 'inspection' ? true : undefined
    })
    const state = JSON.parse(await readFile(statePath, 'utf8')) as SavedState
    assert.deepEqual(state.setup, SETUP)
    assert.ok(existsSync(state.worktree.wtDir))
    assert.equal(state.sessionModel, 'fixture/lead:off')
    const ledger = await readFile(join(runDir, 'ledger.md'), 'utf8')
    assert.ok(ledger.includes('ответ не по схеме'))
    assert.ok(ledger.includes('настройка подтверждена'))
    assert.ok(!ledger.includes('ход модели сессии регламента'),
      'the null model of the regulation session took no turn')
    const calls = await lines(audit)
    assert.equal(calls.filter((call) => call.agent !== true).length, 0,
      'every call of the stub provider came from an agent')
    // Every agent call before the first assignment of the architect of stage 1 is a
    // turn of the moderator.
    const agents = calls.filter((call) => call.agent === true)
    const architect = agents.findIndex((call) =>
      String(call.lastUser).includes('# Архитектор:'))
    const moderator = architect === -1 ? agents : agents.slice(0, architect)
    assert.equal(moderator.length, 2)
    assert.ok(Number(moderator[1].users) >= 2, 'the correction reached the same session')
    const info = await terminal.command({ type: 'get_state' })
    const model = (info.data as { model?: { provider?: string } } | undefined)?.model
    assert.equal(model?.provider, 'mega-slam')
  } finally {
    await terminal.stop()
  }
})
