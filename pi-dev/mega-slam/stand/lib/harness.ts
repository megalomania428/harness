// cspell:ignore gpgsign NOSYSTEM PREC sessiond subagents unref USERPROFILE
// cspell:ignore Ревью регламента
// cspell:ignore Скаут спеке спеки Доработчик спека Перепроверка
// The stand framework: the files of one scenario, the drivers of pi-web, of a terminal
// Pi in the RPC mode and of its TUI under tmux, and the node:test wrapper of a
// scenario. It runs inside the stand image, see scripts/stand.sh: MS_STAND_PREFIX names
// the npm prefix with Pi, pi-subagents and pi-web of their releases.
import assert from 'node:assert/strict'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import {
  appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync,
  readFileSync, realpathSync, symlinkSync, writeFileSync
} from 'node:fs'
import { request } from 'node:http'
import { createServer, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import type { Rule } from './provider.ts'
const LIB = dirname(fileURLToPath(import.meta.url))
const STAND = dirname(LIB)
const PACKAGE = dirname(STAND)
const FIXTURES = join(STAND, 'fixtures')
export const SETUP_HEAD = 'Модератор: настройка прогона'
export const IDLE_HEAD = 'Модератор: простой агента'
export const ARCH_HEAD = 'Архитектор: исследование'
export const REMARKS_HEAD = 'Архитектор: замечания к спеке'
export const AMEND_HEAD = 'Архитектор: поправка прогона'
export const SCOUT_HEAD = 'Скаут: поиск фактов'
export const SCOUT_PREC_HEAD = 'Скаут: прецеденты'
export const REVIEW_HEAD = 'Ревью спеки'
export const SPEC_RECHECK_HEAD = 'Перепроверка исправлений спеки'
export const CONSULT_HEAD = 'Консультация по исследованию'
export const CHECK_CONSULT_HEAD = 'Консультация по проверке результата'
export const EXEC_HEAD = 'Исполнитель: выполнение спеки'
export const CHECK_HEAD = 'Архитектор: проверка результата'
export const FIXER_HEAD = 'Доработчик: спека исправлений'
export const FINAL_HEAD = 'Финальное ревью'
export const FINAL_RECHECK_HEAD = 'Перепроверка исправлений итога'
export const FINAL_ARCH_HEAD = 'Архитектор: замечания финального ревью'
export const EXPERT_HEAD = 'Академия: проверка итога'
export const EXPERT_RECHECK_HEAD = 'Академия: перепроверка'
export const EXEC_FIX_HEAD = 'Исполнитель: исправления после финального ревью'
export const EXEC_CHECK_HEAD = 'Исполнитель: полная проверка'
export const COMMIT_HEAD = 'Модератор: сообщение коммита'
export const FINAL_REPEAT_HEAD = 'Повторное финальное ревью'
export const ANSWERS = 'Ответы человека на твои вопросы'
export const RESUMED = 'Прогон продолжен после паузы'
export const DEFAULT_WAIT_MS = 90_000
function required (name: string): string {
  const value = process.env[name]
  if (value === undefined || value === '') throw new Error(`${name} is not set`)
  return value
}
const modules = (): string => join(required('MS_STAND_PREFIX'), 'node_modules')
const piCli = (): string =>
  join(modules(), '@earendil-works', 'pi-coding-agent', 'dist', 'cli.js')
export async function sleep (ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms)) // DevSkim: ignore DS172411
}
// The single fixed wait of the stand: a window in which something must not happen.
// Every positive expectation waits for its event, file or ledger line instead.
export async function observe (ms: number): Promise<void> {
  await sleep(ms)
}
type Probe<T> = () => Promise<T | undefined | false> | T | undefined | false
export async function waitFor<T> (
  what: string, probe: Probe<T>, timeoutMs = DEFAULT_WAIT_MS, stepMs = 200
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await probe()
    if (value !== undefined && value !== false) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await sleep(stepMs)
  }
}
export function cut (text: unknown, n = 400): string {
  return String(text).replace(/\s+/g, ' ').slice(0, n)
}
export function jsonLines<T> (file: string): T[] {
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8').split('\n').filter((line) => line !== '')
    .map((line) => JSON.parse(line) as T)
}
async function freePort (): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => { // DevSkim: ignore DS162092
      const { port } = server.address() as AddressInfo
      server.close(() => { resolve(port) })
    })
  })
}
interface Reply { status: number, body: unknown }
const NOTICE = /mega-slam: [^"\\]*/g
async function api (
  port: number, method: string, route: string, body?: unknown
): Promise<Reply> {
  const payload = body === undefined ? undefined : JSON.stringify(body)
  return await new Promise((resolve, reject) => {
    const req = request({
      host: '127.0.0.1', // DevSkim: ignore DS162092
      port,
      method,
      path: route,
      headers: payload === undefined ? {} : { 'content-type': 'application/json' }
    }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => { chunks.push(chunk) })
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let parsed: unknown = text
        try {
          parsed = text === '' ? undefined : JSON.parse(text)
        } catch {
          // Not JSON: the text itself.
        }
        resolve({ status: res.statusCode ?? 0, body: parsed })
      })
    })
    req.setTimeout(60_000, () => { // DevSkim: ignore DS172411
      req.destroy(new Error(`${method} ${route} timed out`))
    })
    req.on('error', reject)
    if (payload !== undefined) req.write(payload)
    req.end()
  })
}
const GIT_ENV = {
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'stand',
  GIT_AUTHOR_EMAIL: 'stand@example.invalid',
  GIT_COMMITTER_NAME: 'stand',
  GIT_COMMITTER_EMAIL: 'stand@example.invalid'
}
export function git (cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], {
    cwd, encoding: 'utf8', env: { ...process.env, ...GIT_ENV }
  })
}
function initRepo (dir: string, files: Record<string, string> = {}): string {
  mkdirSync(dir, { recursive: true })
  git(dir, 'init', '-q', '-b', 'master')
  writeFileSync(join(dir, 'README.md'), '# fixture\n')
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true })
    writeFileSync(join(dir, name), text)
  }
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'init')
  return realpathSync(dir)
}
export interface Choice { id: string, thinking: string }
const choice = (id: string, thinking = 'off'): Choice => ({ id, thinking })
const PAIR = [choice('stand/worker'), choice('stand/lead')]
export const SCOUT_PAIR = [choice('stand/worker', 'medium'), choice('stand/lead', 'high')]
// The setup the moderator of the stand answers, checked against state.json.
export function standSetup (
  options: { idle?: number, scouts?: Choice[] } = {}
): Record<string, unknown> {
  return {
    variant: '06',
    models: {
      architect: [choice('stand/lead')],
      scout: options.scouts ?? [choice('stand/worker')],
      reviewer: PAIR,
      expert: [choice('stand/lead')],
      executor: PAIR,
      fixer_simple: PAIR,
      fixer_complex: PAIR
    },
    idle_minutes: options.idle ?? 5,
    repo_syllable: 'work',
    task_syllable: 'demo',
    reason: 'стенд'
  }
}
// What a scenario sets up besides the defaults.
export interface Options {
  // The stage registry of a copy of the package: the fixture stage of the core and
  // the watch scenarios under the id of inspection, or the real stages with the
  // fixture of the missing end of execution.
  registry?: 'core' | 'coordinator'
  // The fixture watcher: interrupts an agent by a mark file.
  watch?: boolean
  setup?: Record<string, unknown>
  // More Pi extensions of stand/fixtures/, by file name.
  extensions?: string[]
  env?: Record<string, string>
  // The plan lies in the project repository, as a coordinator names it.
  planInWork?: boolean
}
function replaceOnce (file: string, from: string, to: string): void {
  const text = readFileSync(file, 'utf8')
  const count = text.split(from).length - 1
  if (count !== 1) throw new Error(`${file}: ${String(count)} matches of ${from}`)
  writeFileSync(file, text.replace(from, to))
}
const CORE_REGISTRY = `import type { StageRegistry } from '../core/stage.ts'
import { setupStage } from './setup/index.ts'
import { standStage } from './stand-stage.ts'
export const STAGES: StageRegistry = { setup: setupStage, inspection: standStage }
`
const COORDINATOR_REGISTRY = `import type { StageRegistry } from '../core/stage.ts'
import { STAGES as PRODUCT } from './product-registry.ts'
import { standExecution } from './stand-execution.ts'
export const STAGES: StageRegistry = { ...PRODUCT, execution: standExecution }
`
// A copy of the package with the fixtures of the scenario; the rest of the scenarios
// load the package itself.
function packageCopy (root: string, options: Options): string {
  const copy = join(root, 'mega-slam')
  mkdirSync(copy)
  cpSync(join(PACKAGE, 'package.json'), join(copy, 'package.json'))
  cpSync(join(PACKAGE, 'src'), join(copy, 'src'), { recursive: true })
  symlinkSync(join(PACKAGE, 'node_modules'), join(copy, 'node_modules'))
  const stages = join(copy, 'src', 'stages')
  if (options.registry === 'core') {
    cpSync(join(FIXTURES, 'stage.ts'), join(stages, 'stand-stage.ts'))
    writeFileSync(join(stages, 'registry.ts'), CORE_REGISTRY)
  }
  if (options.registry === 'coordinator') {
    cpSync(join(stages, 'registry.ts'), join(stages, 'product-registry.ts'))
    cpSync(join(FIXTURES, 'execution.ts'), join(stages, 'stand-execution.ts'))
    writeFileSync(join(stages, 'registry.ts'), COORDINATOR_REGISTRY)
  }
  if (options.watch === true) {
    cpSync(join(FIXTURES, 'watch.ts'), join(copy, 'src', 'watch', 'stand-watch.ts'))
    const extension = join(copy, 'src', 'extension.ts')
    replaceOnce(extension, "import { idleWatch } from './watch/index.ts'\n",
      "import { idleWatch } from './watch/index.ts'\n" +
      "import { standWatch } from './watch/stand-watch.ts'\n")
    replaceOnce(extension, 'watchers: [idleWatch(), escalationWatch()],',
      'watchers: [idleWatch(), escalationWatch(), standWatch()],')
  }
  return copy
}
// The files of one scenario: a project repo, a specs repo, the profile of Pi and the
// plan the command is given, with the environment of the Pi processes.
export interface Fixture {
  root: string
  home: string
  agent: string
  sessions: string
  data: string
  work: string
  specs: string
  plan: string
  audit: string
  script: string
  setup: Record<string, unknown>
  env: Record<string, string>
}
function layout (options: Options): Fixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'stand-')))
  const [home, agent, sessions, data] = ['home', 'agent', 'sessions', 'data']
    .map((name) => join(root, name))
  for (const dir of [home, agent, sessions, data]) mkdirSync(dir, { recursive: true })
  const planRel = join('mega-slam', '_plans', '20990101-10-demo-run.md')
  const planText = '# Demo\n\nA demo run.\n'
  const work = initRepo(join(root, 'work'),
    options.planInWork === true ? { [planRel]: planText } : {})
  const specs = initRepo(join(root, 'specs'))
  let plan = join(work, planRel)
  if (options.planInWork !== true) {
    plan = join(root, 'plans', planRel)
    mkdirSync(dirname(plan), { recursive: true })
    writeFileSync(plan, planText)
  }
  const audit = join(root, 'audit.jsonl')
  const script = join(root, 'script.json')
  writeFileSync(script, '[]')
  const copy = options.registry !== undefined || options.watch === true
  const extensions = [join(LIB, 'provider.ts'),
    ...(options.extensions ?? []).map((name) => join(FIXTURES, name))]
  writeFileSync(join(agent, 'settings.json'), JSON.stringify({
    defaultProvider: 'stand',
    defaultModel: 'lead',
    compaction: { enabled: false },
    retry: { enabled: false },
    packages: [join(modules(), '@raven428', 'pi-subagents'),
      copy ? packageCopy(root, options) : PACKAGE],
    extensions
  }))
  writeFileSync(join(root, 'web-config.json'), '{}\n')
  writeFileSync(join(data, 'projects.json'), JSON.stringify({
    projects: [{
      id: 'stand-project', name: 'work', path: work, createdAt: new Date().toISOString()
    }]
  }))
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: home,
    TERM: 'xterm-256color',
    LANG: 'C.UTF-8',
    TMPDIR: tmpdir(),
    XDG_CONFIG_HOME: join(root, 'config'),
    XDG_CACHE_HOME: join(root, 'cache'),
    PI_CODING_AGENT_DIR: agent,
    PI_CODING_AGENT_SESSION_DIR: sessions,
    PI_OFFLINE: '1',
    PI_TELEMETRY: '0',
    SPECS_REPO: specs,
    WT_ROOT: join(root, 'worktrees'),
    ...GIT_ENV,
    STAND_AUDIT: audit,
    STAND_SCRIPT: script,
    STAND_RPC_LOG: join(root, 'rpc.jsonl'),
    STAND_PEER_LOG: join(root, 'peer.jsonl'),
    ...options.env
  }
  return {
    root,
    home,
    agent,
    sessions,
    data,
    work,
    specs,
    plan,
    audit,
    script,
    setup: options.setup ?? standSetup(),
    env
  }
}
// A provider call or an event of the audit the provider writes.
export interface Call {
  at: number
  event?: 'hold' | 'error' | 'status'
  model: string
  agent: boolean
  role?: string
  pid: number
  users: number
  lastUser: string
  rule?: string
  who?: string
  results: string
  probed?: string[]
  hold?: string
  error?: string
}
export interface AgentView {
  sessionKey?: string
  runIds: string[]
  notes?: string[]
  pending?: { runId?: string }
}
// The fields of state.json the scenarios read.
export interface StateView {
  phase: string
  runRel: string
  setup?: unknown
  worktree: { wtDir: string }
  sessionModel?: string
  agents: Record<string, AgentView>
  paused?: { since: string }
  committed?: boolean
  amends: unknown[]
  prompts?: Array<{ peer?: { requestId?: string } }>
  watch?: { episodes?: Record<string, unknown>, escalations?: Record<string, unknown> }
  results: Record<string, unknown>
  stage?: { id: string, data: unknown }
  coordinator?: { sessionId: string, sessionFile: string, reported?: string }
}
export interface Dialog { id: string, kind: string, title: string, options: string[] }
export interface PlayOptions { badFirst?: boolean, holdModerator?: boolean }
abstract class Base {
  readonly notices: string[] = []
  // The turns outside the agents the scenario made and checked: assertClean wants
  // exactly as many.
  ownTurns = 0
  readonly fx: Fixture
  constructor (fx: Fixture) {
    this.fx = fx
  }

  abstract boot (): Promise<void>
  abstract send (text: string): Promise<void>
  abstract dialogs (): Promise<Dialog[]>
  abstract respond (dialog: Dialog, value: string): Promise<void>
  abstract reload (): Promise<void>
  abstract stop (): Promise<void>
  abstract log (): string
  // The rules of the provider: the given ones first, then the moderator of the setup
  // and the scout that writes its report.
  play (extra: Rule[], options: PlayOptions = {}): void {
    const json = this.fx.setup
    const rules: Rule[] = [
      ...extra,
      ...(options.holdModerator === true
        ? [{
            id: 'mod-hold', role: 'moderator', has: SETUP_HEAD, hold: 'mod', max: 1, json
          }]
        : []),
      {
        id: 'mod-bad',
        role: 'moderator',
        has: SETUP_HEAD,
        max: options.badFirst === true ? 1 : 0,
        json: { variant: '06' }
      },
      { id: 'mod-ok', role: 'moderator', has: SETUP_HEAD, json },
      { id: 'mod-fix', role: 'moderator', has: 'Ответ не по схеме задания:', json },
      { id: 'scout-ok', role: 'scout', kind: 'scout' }
    ]
    this.script(rules)
  }

  script (rules: Rule[]): void { writeFileSync(this.fx.script, JSON.stringify(rules)) }
  rules (): Rule[] { return JSON.parse(readFileSync(this.fx.script, 'utf8')) as Rule[] }
  audit (): Call[] { return jsonLines<Call>(this.fx.audit) }
  calls (): Call[] { return this.audit().filter((line) => line.event === undefined) }
  holds (): Call[] { return this.audit().filter((line) => line.event === 'hold') }
  release (name: string): void { writeFileSync(`${this.fx.audit}.release-${name}`, '') }
  rpcLog (): Array<Record<string, unknown>> {
    return jsonLines(this.fx.env.STAND_RPC_LOG)
  }

  peerLog (): Array<Record<string, unknown>> {
    return jsonLines(this.fx.env.STAND_PEER_LOG)
  }

  async allNotices (): Promise<string[]> { return this.notices }
  runDir (): string | undefined {
    const walk = (dir: string): string | undefined => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === '.git') continue
        const full = join(dir, entry.name)
        if (!entry.isDirectory()) {
          if (entry.name === 'state.json') return dir
          continue
        }
        const found = walk(full)
        if (found !== undefined) return found
      }
      return undefined
    }
    return walk(this.fx.specs)
  }

  dir (): string {
    const dir = this.runDir()
    if (dir === undefined) throw new Error('no run directory')
    return dir
  }

  state (): StateView | undefined {
    const dir = this.runDir()
    if (dir === undefined) return undefined
    return JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')) as StateView
  }

  now (): StateView {
    const state = this.state()
    if (state === undefined) throw new Error('no state.json')
    return state
  }

  file (name: string): string {
    const dir = this.runDir()
    if (dir === undefined) return ''
    const file = join(dir, name)
    return existsSync(file) ? readFileSync(file, 'utf8') : ''
  }

  ledger (): string { return this.file('ledger.md') }
  agentKey (prefix: string): string {
    const key = Object.keys(this.now().agents).find((name) => name.startsWith(prefix))
    if (key === undefined) throw new Error(`no agent ${prefix}`)
    return key
  }

  async phase (...wanted: string[]): Promise<StateView> {
    return await waitFor(`phase ${wanted.join('/')}`, () => {
      const state = this.state()
      return state !== undefined && wanted.includes(state.phase) ? state : undefined
    })
  }

  async until<T> (what: string, probe: Probe<T>, timeoutMs?: number): Promise<T> {
    return await waitFor(what, probe, timeoutMs)
  }

  // The core writes the ledger line of an event before it saves state.json, so a check
  // of the saved state waits for it instead of reading it once after the line.
  async settled<T> (
    what: string, probe: (state: StateView) => T | undefined | false, timeoutMs?: number
  ): Promise<T> {
    return await waitFor(what, () => {
      const state = this.state()
      return state === undefined ? undefined : probe(state)
    }, timeoutMs)
  }

  // A note reached a working agent by steer: the core saves it with this mark only after
  // the steer, while its ledger line comes before the steer.
  async steered (key: string, text: string): Promise<void> {
    const mark = `${text} (повтор заметки, отправленной во время хода)`
    await this.settled(`the steer of the note to ${key}`, (state) =>
      state.agents[key]?.notes?.includes(mark), 60_000)
  }

  async line (text: string, timeoutMs?: number): Promise<void> {
    await waitFor(`the ledger line «${text}»`,
      () => this.ledger().includes(text), timeoutMs)
  }

  // The ledger tells every open of the regulation session: a reload or a restart adds
  // one more line.
  opens (): number {
    return this.ledger().split('\n').filter((line) =>
      line.includes('сессия регламента открыта')).length
  }

  async reopened (before: number): Promise<void> {
    await waitFor('the reopen of the regulation session', () => this.opens() > before)
  }

  async held (name: string, timeoutMs?: number): Promise<Call> {
    return await waitFor(`the hold ${name}`,
      () => this.holds().find((hold) => hold.hold === name), timeoutMs)
  }

  async paused (): Promise<StateView> {
    return await waitFor('the pause', () => {
      const state = this.state()
      return state?.paused !== undefined ? state : undefined
    }, 60_000)
  }

  // Waits for a pending dialog the predicate takes and answers it with value(dialog).
  async answer (
    match: (dialog: Dialog) => boolean,
    value: string | ((dialog: Dialog) => string),
    timeoutMs = DEFAULT_WAIT_MS
  ): Promise<Dialog> {
    const dialog = await waitFor('a dialog', async () =>
      (await this.dialogs()).find(match), timeoutMs)
    await this.respond(dialog, typeof value === 'function' ? value(dialog) : value)
    return dialog
  }

  async pick (title: string, option: string): Promise<Dialog> {
    return await this.answer((dialog) => dialog.title.includes(title), (dialog) => {
      const found = dialog.options.find((text) => text.includes(option))
      if (found === undefined) throw new Error(`no option ${option} in ${dialog.title}`)
      return found
    })
  }

  async confirmSetup (): Promise<Dialog> {
    return await this.answer((dialog) => dialog.title.startsWith('Настройка прогона'),
      'Подтвердить', 120_000)
  }

  async startRun (): Promise<void> {
    await this.send(`/mega-slam ${this.fx.plan}`)
    await this.confirmSetup()
  }

  // Every call of the provider came from an agent: the model of a regulation session
  // took no turn. A coordinator stub answering a question of the run is no such call.
  assertClean (): void {
    const outside = this.calls().filter((call) =>
      !call.agent && !/mega-slam\.(questions|outcome)/.test(call.lastUser))
    assert.equal(outside.length, this.ownTurns,
      'no call of the provider by a regulation session')
  }

  dump (error: unknown): void {
    const text = error instanceof Error ? error.stack ?? error.message : String(error)
    console.log('FAILED:', text)
    console.log('AUDIT:', JSON.stringify(this.audit().slice(-40)).slice(-6000))
    console.log('LEDGER:', this.ledger().slice(-4000))
    console.log('STATE:', JSON.stringify(this.state() ?? null).slice(0, 3000))
    console.log('RPC LOG:', JSON.stringify(this.rpcLog()).slice(-2000))
    console.log('PEER LOG:', JSON.stringify(this.peerLog()).slice(-2000))
    console.log('NOTICES:', JSON.stringify(this.notices.slice(-10)))
    console.log('LOG:', this.log().slice(-4000))
  }
}
// A terminal Pi in the RPC mode: commands as JSON lines on stdin, events on stdout.
export class Rpc extends Base {
  readonly mode = 'rpc' as const
  records: Array<Record<string, unknown>> = []
  private readonly past: Array<Record<string, unknown>> = []
  private readonly prompts = new Set<string>()
  private readonly responded = new Set<string>()
  private buffer = ''
  private sequence = 0
  private process: ChildProcess | undefined
  get child (): ChildProcess {
    if (this.process === undefined) throw new Error('the terminal Pi is not running')
    return this.process
  }

  async boot (extra: string[] = []): Promise<void> {
    // The records of an earlier process stay for assertClean: a prompt it turned down
    // before a restart still fails the scenario.
    this.past.push(...this.records)
    this.records = []
    this.buffer = ''
    const out = openSync(join(this.fx.root, 'pi-rpc.log'), 'a')
    const child = spawn(process.execPath, [piCli(), '--mode', 'rpc', ...extra], {
      cwd: this.fx.work, env: this.fx.env, stdio: ['pipe', 'pipe', out]
    })
    this.process = child
    child.stdout?.on('data', (chunk: Buffer) => {
      this.buffer += chunk.toString('utf8')
      for (let at = this.buffer.indexOf('\n'); at >= 0; at = this.buffer.indexOf('\n')) {
        const line = this.buffer.slice(0, at)
        this.buffer = this.buffer.slice(at + 1)
        appendFileSync(join(this.fx.root, 'pi-rpc.out.jsonl'), `${line}\n`)
        try {
          const record = JSON.parse(line) as Record<string, unknown>
          this.records.push(record)
          if (record.method === 'notify') this.notices.push(String(record.message))
        } catch {
          // Not a record of the protocol.
        }
      }
    })
    await waitFor('the terminal Pi', async () => {
      const state = await this.command({ type: 'get_state' }).catch(() => undefined)
      return state?.success === true ? state : undefined
    }, 60_000)
  }

  private write (body: Record<string, unknown>): string {
    const id = `c${String(++this.sequence)}`
    this.child.stdin?.write(`${JSON.stringify({ id, ...body })}\n`)
    return id
  }

  async command (body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const id = this.write(body)
    return await waitFor(`response ${id}`, () => this.records.find((record) =>
      record.type === 'response' && record.id === id), 60_000)
  }

  // A command with a dialog answers only when the dialog is closed, so the response is
  // not awaited; assertClean checks that none of them failed.
  async send (text: string): Promise<void> {
    this.prompts.add(this.write({ type: 'prompt', message: text }))
  }

  async dialogs (): Promise<Dialog[]> {
    return this.records.filter((record) => record.type === 'extension_ui_request' &&
      ['select', 'input', 'confirm'].includes(String(record.method)) &&
      !this.responded.has(String(record.id)))
      .map((record) => ({
        id: String(record.id),
        kind: String(record.method),
        title: String(record.title),
        options: Array.isArray(record.options) ? record.options.map(String) : []
      }))
  }

  async respond (dialog: Dialog, value: string): Promise<void> {
    this.responded.add(dialog.id)
    this.child.stdin?.write(`${JSON.stringify({
      type: 'extension_ui_response', id: dialog.id, value
    })}\n`)
  }

  async reload (): Promise<void> { await this.send('/stand-reload') }
  async model (): Promise<string | undefined> {
    const info = await this.command({ type: 'get_state' })
    return (info.data as { model?: { provider?: string } } | undefined)?.model?.provider
  }

  async sessionFile (): Promise<string> {
    const info = await this.command({ type: 'get_state' })
    const file = (info.data as { sessionFile?: string } | undefined)?.sessionFile
    if (file === undefined) throw new Error('no session file')
    return file
  }

  // The process ends and a new Pi opens the same session file on the model of the stub.
  async restart (file: string): Promise<void> {
    await this.stop()
    await this.boot(['--session', file, '--model', 'stand/lead'])
  }

  async exited (): Promise<void> {
    const child = this.child
    await waitFor('the exit of the terminal Pi', () =>
      child.exitCode !== null || child.signalCode !== null, 60_000)
  }

  async stop (): Promise<void> {
    const child = this.process
    if (child === undefined || child.exitCode !== null) return
    if (child.signalCode !== null) return
    child.kill('SIGTERM')
    await new Promise((resolve) => {
      child.once('exit', resolve)
      setTimeout(resolve, 10_000).unref() // DevSkim: ignore DS172411
    })
  }

  assertClean (): void {
    super.assertClean()
    const failed = [...this.past, ...this.records].filter((record) =>
      record.type === 'response' && this.prompts.has(String(record.id)) &&
      record.success === false)
    assert.deepEqual(failed, [], 'every prompt of the stand was accepted')
  }

  log (): string {
    const file = join(this.fx.root, 'pi-rpc.log')
    return existsSync(file) ? readFileSync(file, 'utf8') : ''
  }
}
interface Created { id: string, path: string }
type SessionList = Array<Record<string, unknown>> | {
  sessions?: Array<Record<string, unknown>>
}
// pi-web as the browser drives it: the sessiond and the web process, the commands by
// the prompt route, the dialogs by the status and answer routes. id is the session the
// common methods address; a coordinator scenario opens more of them.
export class Web extends Base {
  readonly mode = 'web' as const
  id = ''
  sessionPath = ''
  private port = 0
  private processes: ChildProcess[] = []
  private readonly sockets = new Map<string, WebSocket>()
  // The event streams by session, so a notice is confirmed in the session it names.
  private readonly events = new Map<string, string[]>()
  private webEnv: Record<string, string> = {}
  private logFd = 0
  async boot (): Promise<void> {
    const { root, home, data } = this.fx
    this.port = await freePort()
    this.webEnv = {
      ...this.fx.env,
      USERPROFILE: home,
      PI_WEB_CONFIG: join(root, 'web-config.json'),
      PI_WEB_DATA_DIR: data,
      PI_WEB_PROJECTS_FILE: join(data, 'projects.json'),
      PI_WEB_SESSIOND_SOCKET: join(data, 'sessiond.sock'),
      PI_WEB_HOST: '127.0.0.1', // DevSkim: ignore DS162092
      PI_WEB_PORT: String(this.port)
    }
    this.logFd = openSync(join(root, 'pi-web.log'), 'a')
    await this.spawnAll()
    const created = await this.create()
    this.id = created.id
    this.sessionPath = created.path
  }

  private async spawnAll (): Promise<void> {
    const server = join(modules(), '@raven428', 'pi-web', 'dist', 'server')
    this.processes = ['sessiond.js', 'index.js'].map((name) =>
      spawn(process.execPath, [join(server, name)], {
        cwd: this.fx.work, env: this.webEnv, stdio: ['ignore', this.logFd, this.logFd]
      }))
    await waitFor('pi-web', async () => {
      for (const child of this.processes) {
        if (child.exitCode !== null) {
          throw new Error(`pi-web exited: ${this.log().slice(-3000)}`)
        }
      }
      try {
        return (await this.web('GET', '/api/sessiond/health')).status === 200
      } catch {
        return undefined
      }
    }, 40_000)
  }

  async web (method: string, route: string, body?: unknown): Promise<Reply> {
    return await api(this.port, method, route, body)
  }

  private query (): string { return `cwd=${encodeURIComponent(this.fx.work)}` }
  // A new session made as the browser does; its events are recorded.
  async create (): Promise<Created> {
    const reply = await this.web('POST', '/api/sessions', { cwd: this.fx.work })
    assert.ok(reply.status >= 200 && reply.status < 300,
      `session: ${JSON.stringify(reply.body)}`)
    const created = reply.body as Created
    await this.listen(created.id)
    return created
  }

  async listen (id: string): Promise<void> {
    const host = `127.0.0.1:${String(this.port)}` // DevSkim: ignore DS162092
    const url = `ws://${host}/api/sessions/${id}/events` // DevSkim: ignore DS137138
    const socket = new WebSocket(url)
    // pi-web sends its events as binary frames, which Node hands over as Blob.
    socket.binaryType = 'arraybuffer'
    socket.addEventListener('message', (event) => {
      const text = typeof event.data === 'string'
        ? event.data
        : new TextDecoder().decode(event.data as ArrayBuffer)
      appendFileSync(join(this.fx.root, `web-events-${id}.jsonl`), `${text}\n`)
      this.events.set(id, [...(this.events.get(id) ?? []), text])
      for (const found of text.matchAll(NOTICE)) this.notices.push(found[0])
    })
    this.sockets.set(id, socket)
    await waitFor('the event socket', () => socket.readyState === WebSocket.OPEN, 10_000)
  }

  async prompt (id: string, text: string): Promise<void> {
    const reply = await this.web('POST', `/api/sessions/${id}/prompt`,
      { cwd: this.fx.work, text })
    assert.equal(reply.status, 200, `prompt accepted: ${JSON.stringify(reply.body)}`)
  }

  async send (text: string): Promise<void> { await this.prompt(this.id, text) }
  async command (id: string, text: string): Promise<void> {
    const reply = await this.web('POST', `/api/sessions/${id}/commands/run`,
      { cwd: this.fx.work, text })
    assert.equal(reply.status, 200, `command accepted: ${JSON.stringify(reply.body)}`)
  }

  async status (id = this.id): Promise<Record<string, unknown> | undefined> {
    const reply = await this.web('GET', `/api/sessions/${id}/status?${this.query()}`)
    return reply.body as Record<string, unknown> | undefined
  }

  async dialogs (): Promise<Dialog[]> {
    const status = await this.status()
    const pending = (status?.pendingDialogs ?? []) as Array<{
      dialogId: string
      kind: string
      title: string
      options?: string[]
    }>
    return pending.map((dialog) => ({
      id: dialog.dialogId,
      kind: dialog.kind,
      title: String(dialog.title),
      options: dialog.options ?? []
    }))
  }

  async respond (dialog: Dialog, value: string): Promise<void> {
    const reply = await this.web('POST', `/api/sessions/${this.id}/dialogs/answer`,
      { cwd: this.fx.work, dialogId: dialog.id, value })
    assert.ok(reply.status >= 200 && reply.status < 300,
      `dialog answer: ${JSON.stringify(reply.body)}`)
  }

  // Both processes of pi-web end and start again; the session reopens by its status.
  async restart (): Promise<void> {
    await this.stop()
    await this.spawnAll()
    await this.listen(this.id)
  }

  async reload (): Promise<void> {
    const reply = await this.web('POST', `/api/sessions/${this.id}/reload`,
      { cwd: this.fx.work })
    assert.equal(reply.status, 200, `reload: ${JSON.stringify(reply.body)}`)
  }

  async abort (): Promise<void> {
    const reply = await this.web('POST', `/api/sessions/${this.id}/abort`,
      { cwd: this.fx.work })
    assert.equal(reply.status, 200, `abort: ${JSON.stringify(reply.body)}`)
  }

  async allNotices (): Promise<string[]> {
    const reply = await this.web('GET',
      `/api/sessions/${this.id}/notifications?${this.query()}`)
    const text = JSON.stringify(reply.body ?? '')
    return [...this.notices, ...[...text.matchAll(NOTICE)].map((found) => found[0])]
  }

  // The text a session announced: both in its event stream and in its notification
  // list, as the feed and the list of the browser show it.
  async seen (id: string, text: string): Promise<string> {
    return await waitFor(`${text} in the notices of ${id}`, async () => {
      const route = `/api/sessions/${id}/notifications?${this.query()}`
      const reply = await this.web('GET', route)
      const listed = JSON.stringify(reply.body ?? '')
      const own = (this.events.get(id) ?? []).join('\n')
      if (!listed.includes(text) || !own.includes(text)) return undefined
      return `${listed}\n${own}`
    }, 30_000)
  }

  // One request of the pi-subagents RPC by the /rpc command of the fixture rpc-driver.ts.
  async rpc (
    id: string, method: string, params: unknown
  ): Promise<Record<string, unknown>> {
    const before = this.rpcLog().length
    await this.prompt(id, `/rpc ${method} ${JSON.stringify(params)}`)
    const line = await waitFor(`the ${method} reply`, () => this.rpcLog().slice(before)
      .find((entry) => entry.method === method && entry.sessionId === id), 90_000)
    return line.reply as Record<string, unknown>
  }

  async close (id: string): Promise<void> {
    const reply = await this.web('POST', `/api/sessions/${id}/stop`,
      { cwd: this.fx.work })
    assert.ok(reply.status >= 200 && reply.status < 300,
      `stop: ${JSON.stringify(reply.body)}`)
  }

  async open (id: string): Promise<void> {
    const reply = await this.web('GET', `/api/sessions/${id}/status?${this.query()}`)
    assert.equal(reply.status, 200, `status: ${JSON.stringify(reply.body)}`)
  }

  async children (): Promise<Array<Record<string, unknown>>> {
    const reply = await this.web('GET', `/api/sessions?${this.query()}`)
    const body = reply.body as SessionList | undefined
    const list = Array.isArray(body) ? body : body?.sessions ?? []
    return list.filter((session) => session.parentSessionPath === this.sessionPath)
  }

  async model (): Promise<string | undefined> {
    const file = this.sessionPath
    const text = existsSync(file) ? readFileSync(file, 'utf8') : ''
    return text.includes('"provider":"mega-slam"') ? 'mega-slam' : undefined
  }

  async stop (): Promise<void> {
    for (const socket of this.sockets.values()) {
      try {
        socket.close()
      } catch {
        // Already closed.
      }
    }
    this.sockets.clear()
    for (const child of this.processes) {
      if (child.exitCode !== null || child.signalCode !== null) continue
      const exited = new Promise((resolve) => { child.once('exit', resolve) })
      child.kill('SIGTERM')
      // A daemon that lives on after SIGTERM would keep the test process waiting.
      const kill = setTimeout(() => { // DevSkim: ignore DS172411
        child.kill('SIGKILL')
      }, 10_000)
      await exited
      clearTimeout(kill)
    }
  }

  log (): string {
    const file = join(this.fx.root, 'pi-web.log')
    return existsSync(file) ? readFileSync(file, 'utf8') : ''
  }
}
// The real TUI of Pi in a tmux server of its own inside the container.
export class Tui extends Base {
  readonly mode = 'tui' as const
  private readonly server = `stand${String(process.pid)}`
  private tmux (...args: string[]): string {
    return execFileSync('tmux', ['-L', this.server, ...args], { encoding: 'utf8' })
  }

  async boot (): Promise<void> {
    const { root, work, env } = this.fx
    const quote = (value: string): string => `'${value.replace(/'/g, "'\\''")}'`
    const exports = Object.entries(env).map(([name, value]) =>
      `export ${name}=${quote(value)}`).join('\n')
    const runner = join(root, 'tui.sh')
    const script = `#!/bin/bash\n${exports}\ncd ${quote(work)}\n` +
      `exec ${process.execPath} ${piCli()} 2>>${quote(join(root, 'pi-tui.err'))}\n`
    writeFileSync(runner, script, { mode: 0o755 })
    this.tmux('new-session', '-d', '-s', 't', '-x', '170', '-y', '50', runner)
    await waitFor('the TUI', () => this.screen().trim().length > 0, 60_000)
    // The TUI is ready once its first screen stops changing.
    let last = ''
    await waitFor('a settled TUI screen', () => {
      const now = this.screen()
      const settled = now === last
      last = now
      return settled
    }, 60_000, 1000)
  }

  screen (): string {
    try {
      return this.tmux('capture-pane', '-p', '-t', 't')
    } catch {
      return ''
    }
  }

  // A key whose effect is any change of the screen.
  async press (key: string): Promise<void> {
    const before = this.screen()
    this.tmux('send-keys', '-t', 't', key)
    await waitFor(`the screen after ${key}`, () => this.screen() !== before, 10_000)
  }

  keys (...keys: string[]): void { this.tmux('send-keys', '-t', 't', ...keys) }
  async type (text: string): Promise<void> {
    this.tmux('send-keys', '-t', 't', '-l', text)
    await this.waitScreen(`the typed ${text}`, (screen) => screen.includes(text))
  }

  async send (text: string): Promise<void> {
    await this.type(text)
    this.keys('Enter')
  }

  async waitScreen (
    what: string, probe: (screen: string) => boolean, timeoutMs = DEFAULT_WAIT_MS
  ): Promise<string> {
    return await waitFor(`the screen shows ${what}`, () => {
      const screen = this.screen()
      return probe(screen) ? screen : undefined
    }, timeoutMs)
  }

  async dialogs (): Promise<Dialog[]> { return [] }
  async respond (): Promise<void> {
    throw new Error('the TUI takes keys, not dialog answers')
  }

  async reload (): Promise<void> { await this.send('/stand-reload') }
  async stop (): Promise<void> {
    try {
      this.tmux('kill-server')
    } catch {
      // The server is gone.
    }
  }

  log (): string {
    const err = join(this.fx.root, 'pi-tui.err')
    const stderr = existsSync(err) ? readFileSync(err, 'utf8') : ''
    return `${this.screen()}\n--- stderr\n${stderr}`
  }
}
export type Session = Rpc | Web | Tui
type Body<S> = (s: S) => Promise<void>
// The file of the other driver of a scenario imports its body from this file, so only
// the file scripts/stand.sh runs, named by MS_STAND_SCENARIO, registers its test.
function register<S extends Session> (
  file: string, name: string, make: (fx: Fixture) => S, body: Body<S>, options: Options
): void {
  const scenario = process.env.MS_STAND_SCENARIO
  const own = realpathSync(fileURLToPath(file))
  if (scenario !== undefined && own !== realpathSync(scenario)) return
  void test(name, async () => {
    const s = make(layout(options))
    try {
      await s.boot()
      await body(s)
      s.assertClean()
    } catch (error) {
      s.dump(error)
      throw error
    } finally {
      await s.stop()
    }
  })
}
// One scenario of a test file: the container of the stand runs one file.
export function rpc (
  file: string, name: string, body: Body<Rpc>, options: Options = {}
): void {
  register(file, name, (fx) => new Rpc(fx), body, options)
}
export function web (
  file: string, name: string, body: Body<Web>, options: Options = {}
): void {
  register(file, name, (fx) => new Web(fx), body, options)
}
export function tui (
  file: string, name: string, body: Body<Tui>, options: Options = {}
): void {
  register(file, name, (fx) => new Tui(fx), body, options)
}
// /mega-slam <plan> with the setup form confirmed in any driver.
export async function launch (s: Session): Promise<void> {
  if (s.mode !== 'tui') {
    await s.startRun()
    return
  }
  await s.send(`/mega-slam ${s.fx.plan}`)
  await s.waitScreen('the setup form', (text) =>
    text.includes('Настройка прогона') && text.includes('Подтвердить'), 120_000)
  s.keys('Enter')
}
// The two questions of the stand: «Путь Б» and the free answer «учесть всё».
export async function answerQuestions (s: Session): Promise<void> {
  if (s.mode !== 'tui') {
    await s.pick('Какой путь выбрать?', 'Путь Б')
    await s.answer((dialog) => dialog.title.includes('Что ещё учесть?'), 'учесть всё')
    return
  }
  await s.waitScreen('the question form', (text) =>
    text.includes('Какой путь выбрать?') && text.includes('Путь А'), 120_000)
  await s.press('Down')
  s.keys('Enter')
  await s.waitScreen('the second question', (text) => text.includes('Что ещё учесть?'))
  s.keys('Enter')
  await s.waitScreen('the custom row', (text) => text.includes('✎'))
  await s.type('учесть всё')
  s.keys('Enter')
  await s.waitScreen('the submit tab', (text) =>
    text.includes('Отправить') && text.includes('q1:'))
  s.keys('Enter')
}
// The amendment of the task by the dialogs of /mega-slam amend, in the TUI by the keys.
export async function amendTask (s: Session, text: string): Promise<void> {
  await s.send('/mega-slam amend')
  if (s.mode !== 'tui') {
    await s.answer((dialog) => dialog.title === 'Поправка прогона',
      'Новая редакция задания')
    await s.answer((dialog) => dialog.title.startsWith('Новая редакция задания'), text)
    return
  }
  await s.waitScreen('the amend form', (screen) =>
    screen.includes('Поправка прогона') && screen.includes('Новая редакция задания'))
  await s.press('Down')
  s.keys('Enter')
  await s.waitScreen('the amend input', (screen) =>
    screen.includes('Новая редакция задания или путь'))
  await s.type(text)
  s.keys('Enter')
}
// The setup of the stand is in state.json and the ledger.
export function assertSetUp (s: Session): void {
  const state = s.now()
  assert.deepEqual(state.setup, s.fx.setup)
  assert.ok(existsSync(state.worktree.wtDir), 'the worktree exists')
  assert.equal(state.sessionModel, 'stand/lead:off')
  const ledger = s.ledger()
  assert.ok(ledger.includes('настройка подтверждена'), 'the ledger has the confirmation')
  assert.ok(!ledger.includes('ход модели сессии регламента'), 'no turn of the null model')
}
