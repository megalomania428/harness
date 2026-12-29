// The run state builder and the fakes of Pi and pi-subagents: a test of a stage starts
// the run at any point – a ready spec with its SHA256, an approved spec, a working
// agent – without going through the stages before it.
// cspell:ignore subagents
import { createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Api, Model } from '@earendil-works/pi-ai'
import type { EventBus } from '@earendil-works/pi-coding-agent'
import { pad2 } from '../src/core/fs.ts'
import { ledgerHeader } from '../src/core/ledger.ts'
import type { ModelCatalog } from '../src/core/models.ts'
import { RunController, type ControllerDeps } from '../src/core/run.ts'
import type {
  Completion, Launch, PeerMessage, PeerOpener, PeerReply, RunActivity, RunTurns,
  Subagents, SupervisorRequest
} from '../src/core/rpc.ts'
import type { StageRegistry, UiContext } from '../src/core/stage.ts'
import {
  newRunState, saveState, type AgentRecord, type RunPhase, type RunState, type SetupConfig
} from '../src/core/state.ts'
import type { Role } from '../src/templates.ts'
import { initRepo, tempDir } from './helpers.ts'
// The event bus of a Pi process, delivered synchronously as Pi delivers it.
export function fakeBus (): EventBus {
  const handlers = new Map<string, Set<(data: unknown) => void>>()
  return {
    emit: (channel, data) => {
      for (const handler of handlers.get(channel) ?? []) handler(data)
    },
    on: (channel, handler) => {
      const set = handlers.get(channel) ?? new Set()
      set.add(handler)
      handlers.set(channel, set)
      return () => { set.delete(handler) }
    }
  }
}
export const MODEL = 'fake/lead:high'
export const WORKER = 'fake/worker:medium'
// A catalog of fake models that Pi knows, with credentials and reasoning.
export function fakeCatalog (
  ids: readonly string[] = ['fake/lead', 'fake/worker']
): ModelCatalog {
  const models = ids.map((id): Model<Api> => {
    const [provider, name] = id.split('/')
    return {
      id: name,
      name,
      api: 'openai-completions',
      provider,
      baseUrl: 'http://fake.invalid', // DevSkim: ignore DS137138
      reasoning: true,
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 100000,
      maxTokens: 1000
    }
  })
  return {
    find: (provider, id) => models.find((model) =>
      model.provider === provider && model.id === id),
    hasConfiguredAuth: () => true,
    getAvailable: () => models
  }
}
export function validSetup (overrides: Partial<SetupConfig> = {}): SetupConfig {
  const lead = { id: 'fake/lead', thinking: 'high' }
  const worker = { id: 'fake/worker', thinking: 'medium' }
  return {
    variant: '06',
    models: {
      architect: [lead],
      scout: [worker],
      reviewer: [worker, lead],
      expert: [lead],
      executor: [worker, lead],
      fixer_simple: [worker, lead],
      fixer_complex: [lead, worker]
    },
    idle_minutes: 5,
    repo_syllable: 'repo',
    task_syllable: 'task',
    reason: 'test',
    ...overrides
  }
}
type Method =
  'spawn' | 'resume' | 'steer' | 'interrupt' | 'status' | 'activity' | 'turns' | 'reply' |
  'peerOpener' | 'peerMessage' | 'peerNote' | 'peerAsk' | 'peerCancel'
interface Call {
  method: Method
  id: string
  text: string
  runId?: string
  // The interview of a peerAsk.
  data?: Record<string, unknown>
}
// pi-subagents as the regulation sees it: every launch gets a new run id, a test
// finishes runs by complete() and answers status by setStatus().
export class FakeSubagents implements Subagents {
  readonly calls: Call[] = []
  private counter = 0
  private statusText = 'session idle'
  // A run that is busy and has shown nothing yet.
  private activityValue: RunActivity =
    { state: 'running', session: '', lastActivityAt: '', currentTool: '', openTools: 0 }

  activityError: Error | undefined
  // Holds every activity call until the test opens it.
  activityGate: Promise<void> | undefined
  private readonly completes = new Set<(completion: Completion) => void>()
  private readonly supervisors = new Set<(request: SupervisorRequest) => void>()
  private readonly peerReplies = new Set<(reply: PeerReply) => void>()
  private readonly peerMessages = new Set<(message: PeerMessage) => void>()
  failNext: Error | undefined
  // The terminal: a child answers to its latest run, not to a session.
  terminal = false
  private take (): void {
    const error = this.failNext
    this.failNext = undefined
    if (error !== undefined) throw error
  }

  ping = async (): Promise<Record<string, unknown>> =>
    ({
      capabilities: {
        callerOwnedRuns: true,
        supervisorReply: true,
        statusActivity: {},
        statusTurns: {},
        peerOpen: {},
        peerMessages: {},
        peerAsks: {},
        peerLifecycle: {}
      }
    })

  spawn = async (agent: string, task: string): Promise<Launch> => {
    this.take()
    const runId = `run-${String(++this.counter)}`
    this.calls.push({ method: 'spawn', id: agent, text: task, runId })
    return { runId, sessionKey: this.terminal ? runId : `session-${runId}` }
  }

  resume = async (id: string, message: string): Promise<Launch> => {
    this.take()
    const runId = `run-${String(++this.counter)}`
    this.calls.push({ method: 'resume', id, text: message, runId })
    return { runId, sessionKey: this.terminal ? runId : id }
  }

  steer = async (id: string, message: string): Promise<void> => {
    this.calls.push({ method: 'steer', id, text: message })
  }

  interrupt = async (id: string): Promise<void> => {
    this.take()
    this.calls.push({ method: 'interrupt', id, text: '' })
  }

  status = async (id: string): Promise<string> => {
    this.calls.push({ method: 'status', id, text: '' })
    return this.statusText
  }

  activity = async (id: string): Promise<RunActivity> => {
    this.calls.push({ method: 'activity', id, text: '' })
    if (this.activityGate !== undefined) await this.activityGate
    if (this.activityError !== undefined) throw this.activityError
    return this.activityValue
  }

  turnsValue: RunTurns = { total: 0, items: [] }
  turns = async (id: string, count: number): Promise<RunTurns> => {
    this.calls.push({ method: 'turns', id, text: String(count) })
    return this.turnsValue
  }

  reply = async (runId: string, replyTo: string, message: string): Promise<void> => {
    this.calls.push({ method: 'reply', id: `${runId}/${replyTo}`, text: message })
  }

  openerValue: PeerOpener | undefined
  peerOpener = async (): Promise<PeerOpener | undefined> => {
    this.calls.push({ method: 'peerOpener', id: '', text: '' })
    return this.openerValue
  }

  peerMessage = async (to: string, message: string): Promise<string> => {
    this.calls.push({ method: 'peerMessage', id: to, text: message })
    return `peer-${String(this.calls.length)}`
  }

  peerNote = async (to: string, text: string, details: string): Promise<void> => {
    this.calls.push({ method: 'peerNote', id: to, text: `${text}\n${details}` })
  }

  // The request id of an ask is in runId of its call.
  peerAsk = async (
    to: string, message: string, interview: Record<string, unknown>
  ): Promise<string> => {
    const requestId = `ask-${String(this.calls.length + 1)}`
    this.calls.push(
      { method: 'peerAsk', id: to, text: message, runId: requestId, data: interview })
    return requestId
  }

  peerCancel = async (requestId: string): Promise<void> => {
    this.calls.push({ method: 'peerCancel', id: requestId, text: '' })
  }

  onPeerReply = (handler: (reply: PeerReply) => void): (() => void) => {
    this.peerReplies.add(handler)
    return () => { this.peerReplies.delete(handler) }
  }

  onPeerMessage = (handler: (message: PeerMessage) => void): (() => void) => {
    this.peerMessages.add(handler)
    return () => { this.peerMessages.delete(handler) }
  }

  onComplete = (handler: (completion: Completion) => void): (() => void) => {
    this.completes.add(handler)
    return () => { this.completes.delete(handler) }
  }

  onSupervisor = (handler: (request: SupervisorRequest) => void): (() => void) => {
    this.supervisors.add(handler)
    return () => { this.supervisors.delete(handler) }
  }

  setStatus (text: string): void {
    this.statusText = text
  }

  setActivity (activity: Partial<RunActivity>): void {
    this.activityValue = { ...this.activityValue, ...activity }
  }

  lastRun (): string {
    return `run-${String(this.counter)}`
  }

  complete (runId: string, output: string, extra: Partial<Completion> = {}): void {
    const completion = {
      runId, success: true, state: 'complete', interrupted: false, output, ...extra
    }
    for (const handler of this.completes) handler(completion)
  }

  ask (request: SupervisorRequest): void {
    for (const handler of this.supervisors) handler(request)
  }

  peerReply (reply: PeerReply): void {
    for (const handler of this.peerReplies) handler(reply)
  }

  // A message of another session to the code of this one.
  deliver (message: PeerMessage): void {
    for (const handler of this.peerMessages) handler(message)
  }
}
// A UI of select and input dialogs that answers from a script; an empty script puts
// every dialog off, as a human who did not answer. A gate holds the dialogs open until
// the test opens it, as a human who thinks.
export class FakeUi {
  readonly shown: string[] = []
  readonly notices: string[] = []
  readonly script: Array<string | undefined> = []
  readonly context: UiContext
  gate: Promise<void> | undefined
  constructor () {
    const next = async (title: string): Promise<string | undefined> => {
      this.shown.push(title)
      if (this.gate !== undefined) await this.gate
      return this.script.shift()
    }
    this.context = {
      mode: 'rpc',
      hasUI: true,
      ui: {
        select: async (title: string) => await next(title),
        input: async (title: string) => await next(title),
        confirm: async () => false,
        notify: (text: string) => { this.notices.push(text) },
        custom: async () => undefined
      } as unknown as UiContext['ui']
    }
  }
}
export function json (value: unknown): string {
  return `Готово.\n\n\`\`\`json\n${JSON.stringify(value, null, 2)}\n\`\`\`\n`
}
export interface AgentSeed {
  role: Role
  model: string
  slot?: string
  // A request the agent works on: the run id is known to the fake pi-subagents.
  running?: { purpose: string, template: { stage: string, name: string }, stage?: string }
}
export interface BuildOptions {
  phase?: RunPhase
  stage?: { id: string, data: unknown }
  setup?: SetupConfig
  worktree?: boolean
  spec?: { version: number, text: string, approved?: boolean }
  agents?: AgentSeed[]
  paused?: string
  committed?: boolean
  // The results of the stages before the built point.
  results?: Record<string, unknown>
  // The run directory relative to the specs repository.
  runRel?: string
}
export interface BuiltRun {
  root: string
  runDir: string
  mainDir: string
  state: RunState
  spec?: { path: string, sha256: string }
  subagents: FakeSubagents
  ui: FakeUi
  // loaded: the state of a reopened run, read from state.json.
  controller: (
    stages: StageRegistry, extra?: Partial<ControllerDeps>, loaded?: RunState
  ) => RunController
}
export async function buildRun (options: BuildOptions = {}): Promise<BuiltRun> {
  const root = await tempDir()
  const mainDir = await initRepo(join(root, 'main'))
  const specsRepo = await initRepo(join(root, 'specs'))
  const runRel = options.runRel ?? 'owner/repo/20990101-01-test'
  const runDir = join(specsRepo, runRel)
  await mkdir(runDir, { recursive: true })
  await writeFile(join(runDir, 'task.md'), '# Задание\n\nтестовая задача\n')
  await writeFile(join(runDir, 'ledger.md'), ledgerHeader('тестовая задача'))
  const subagents = new FakeSubagents()
  const agents: Record<string, AgentRecord> = {}
  let counter = 0
  for (const seed of options.agents ?? []) {
    const slot = seed.slot === undefined ? '' : `#${seed.slot}`
    const key = `${seed.role}/${seed.model}${slot}`
    const runId = `seed-${String(++counter)}`
    agents[key] = {
      key,
      role: seed.role,
      model: seed.model,
      sessionKey: `session-${runId}`,
      runIds: [runId],
      notes: [],
      ...(seed.running === undefined
        ? {}
        : {
            pending: {
              operationId: `op-${runId}`,
              stage: seed.running.stage ?? options.stage?.id ?? 'setup',
              purpose: seed.running.purpose,
              answer: seed.running.template,
              assignmentPath: join(runDir, `assignment-${seed.role}-${pad2(counter)}.md`),
              sentAt: new Date().toISOString(),
              runId,
              corrections: 0,
              failures: 0
            }
          })
    }
  }
  const state: RunState = {
    ...newRunState({
      runRel,
      runDir,
      specsRepo,
      mainDir,
      sessionId: 'session-test',
      task: { argument: 'тестовая задача' },
      slug: 'test',
      sessionModel: MODEL
    }),
    phase: options.phase ?? (options.stage === undefined ? 'setup' : 'stage'),
    ...(options.stage === undefined ? {} : { stage: options.stage }),
    ...(options.setup === undefined ? {} : { setup: options.setup }),
    committed: options.committed === true,
    ...(options.results === undefined ? {} : { results: options.results }),
    agents,
    counters: { questions: 0, assignments: counter, prompts: 0 },
    ...(options.paused === undefined
      ? {}
      : { paused: { since: new Date().toISOString(), reason: options.paused } })
  }
  if (options.worktree === true) {
    const wtDir = join(root, 'worktree')
    await mkdir(wtDir)
    state.worktree = { wtDir, branch: 'master-task', head: 'HEAD' }
  }
  let spec: BuiltRun['spec']
  if (options.spec !== undefined) {
    const path = join(runDir, `spec-v${pad2(options.spec.version)}.md`)
    await writeFile(path, options.spec.text)
    const sha256 = createHash('sha256').update(options.spec.text).digest('hex')
    spec = { path, sha256 }
    const approved = options.spec.approved === true ? ', одобрена' : ''
    await writeFile(join(runDir, 'ledger.md'),
      `${ledgerHeader('тестовая задача')}- версия спеки: ${path} ${sha256}${approved}\n`)
  }
  await saveState(state)
  const ui = new FakeUi()
  return {
    root,
    runDir,
    mainDir,
    state,
    ...(spec === undefined ? {} : { spec }),
    subagents,
    ui,
    controller: (stages, extra = {}, loaded = state) => new RunController(loaded, {
      rpc: subagents,
      stages,
      ui: () => ui.context,
      catalog: () => fakeCatalog(),
      toolNames: () => ['compact_context'],
      notify: (text) => { ui.notices.push(text) },
      pollMs: 3_600_000,
      ...extra
    })
  }
}
