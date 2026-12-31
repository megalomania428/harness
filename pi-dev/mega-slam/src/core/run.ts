// cspell:ignore subagents unnarrowed закоммичен подсессии
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { commitRunDir } from '../commit.ts'
import {
  assignmentFields, buildAssignment, listAssignments, type JsonSchema
} from '../templates.ts'
import { agentName } from './agents.ts'
import { askHuman, closedBy, questionsText } from './form.ts'
import { pad2, readContract, writeFileAtomic } from './fs.ts'
import { ledgerOf, type Ledger } from './ledger.ts'
import type { ModelCatalog } from './models.ts'
import {
  answersForAgent, appendDecisions, questionsPath, writeQuestions, type Answers,
  type Question
} from './questions.ts'
import { readReply } from './reply.ts'
import {
  RpcError, statusActivity, type Completion, type Launch, type PeerMessage,
  type PeerReply, type Subagents, type SupervisorRequest
} from './rpc.ts'
import {
  peerItems, saveState, type AgentRecord, type ContractWrite, type Pause, type PeerItem,
  type PendingPrompt, type PendingRequest, type PromptReply, type PromptTarget,
  type RunAction, type RunState
} from './state.ts'
import {
  STAGE_ORDER, type AgentAnswer, type AgentFailure, type AmendAction, type FormContext,
  type RequestSpec, type Stage, type StageContext, type StageEffect, type StageRegistry,
  type StageStep, type UiContext
} from './stage.ts'
// Answers out of schema and failed turns an agent gets back before the run stops for
// the human.
export const MAX_CORRECTIONS = 3
export const MAX_FAILURES = 2
export const DEFAULT_VARIANT = '06'
const AMEND_PURPOSE = 'core:amend'
// The outcomes of the actions of the coordinator state.json keeps.
const ACTIONS_KEPT = 20
// The stage of the requests of the watchers: their answers go to the watchers.
const WATCH_STAGE = 'watch'
// The child a watcher interrupted writes its session file only with its first message,
// after pi-subagents has already called it paused: a resume that finds no file goes again
// every RESUME_RETRY_MS until RESUME_WAIT_MS, then pauses as any failed resume.
const RESUME_RETRY_MS = 2000
const RESUME_WAIT_MS = 30_000
const NO_SESSION_FILE = 'session file does not exist'
const STAGE_NUMBERS: Readonly<Record<string, string>> = {
  setup: '0', inspection: '1', 'spec-review': '2', execution: '3', watch: '0'
}
export const MESSAGES = {
  correction: (problems: readonly string[]): string =>
    `Ответ не по схеме задания:\n${problems.map((item) => `- ${item}`).join('\n')}\n\n` +
    'Повтори ответ: последний блок json строго по схеме задания.',
  failure: (error: string): string =>
    `Ход завершился ошибкой: ${error}\n\nПродолжи задание и закончи ход ответом по ` +
    'схеме задания.',
  resumed: 'Прогон продолжен после паузы. Заверши прерванное задание и закончи ход ' +
    'ответом по его схеме.',
  repeat: 'Регламент перезапустился и не получил итог твоего последнего хода. Повтори ' +
    'итоговый ответ на текущее задание – последний блок json по его схеме.',
  answers: (text: string): string =>
    `Ответы человека на твои вопросы:\n\n\`\`\`json\n${text}\n\`\`\`\n\nПродолжи ` +
    'задание и закончи ход ответом по его схеме.',
  compact: (keep: string, path: string): string =>
    'Перед новым заданием сожми контекст: вызови compact_context с instructions ' +
    `«${keep}» и next «Выполни задание из файла ${path}». До сжатия ничего не делай.`,
  notes: (notes: readonly string[]): string =>
    `Заметки к заданию:\n${notes.map((note) => `- ${note}`).join('\n')}\n\n`
}
export interface ControllerDeps {
  readonly rpc: Subagents
  readonly stages: StageRegistry
  readonly ui: () => UiContext | undefined
  readonly catalog: () => ModelCatalog | undefined
  // The tools of the profile, to know whether agents can compact their context.
  readonly toolNames: () => readonly string[]
  readonly notify: (text: string) => void
  readonly pollMs?: number
  readonly now?: () => Date
  readonly watchers?: readonly Watcher[]
  // Called once the run is done, on every reopening of a done run and after a change of
  // its coordinator, after the effects of the operation; the hook keeps its own record of
  // what it did and handles its own failures.
  readonly finished?: (host: FinishHost) => Promise<void>
  // Sends the question sets on beside the form; without it they go to the form alone.
  readonly questions?: QuestionChannel
  // Takes the messages of other sessions to the code of this one, beside the queue; a
  // message whose work a close cut short goes to the next controller of the run.
  readonly messages?: (host: ChannelHost, message: PeerMessage) => Promise<void>
}
// What a watcher gets from the controller; its calls run in the queue of the
// controller. A watcher changes only state.watch of the state.
export interface WatchHost {
  readonly state: RunState
  readonly ledger: Ledger
  readonly rpc: Subagents
  readonly now: () => Date
  readonly save: () => Promise<void>
  // Interrupts the turn of the agent once the intent is saved, so its interrupted
  // completion is no Stop of the human; false when there is no turn to interrupt or
  // the interrupt failed.
  readonly interrupt: (agentKey: string) => Promise<boolean>
  // Queues a request to an agent as a stage effect does; its answer goes to
  // Watcher.answered, and a request the core gives up on pauses the run.
  readonly request: (spec: RequestSpec) => Promise<void>
  readonly pause: (reason: string) => Promise<void>
}
// A watcher of the run beside the stages, ticking on a timer of its own.
export interface Watcher {
  readonly periodMs: number
  readonly tick: (host: WatchHost) => Promise<void>
  // Called once a pause is saved: a pause lifted before the next tick still ends what
  // the watcher tracks at its start.
  readonly paused?: (host: WatchHost) => Promise<void>
  // The turn its interrupt ended; true when the watcher takes the agent over,
  // otherwise the turn goes on as after a pause.
  readonly interrupted?: (host: WatchHost, agentKey: string) => Promise<boolean>
  // An answer to a request of a watcher; true when the watcher took it.
  readonly answered?: (host: WatchHost, answer: AgentAnswer) => Promise<boolean>
  // The text that resumes an interrupted turn of the agent instead of the common one;
  // undefined leaves it to the next watcher.
  readonly resumeText?: (host: WatchHost, agentKey: string) => Promise<string | undefined>
}
// The writes of the run, which a closed controller still makes from the work it has in
// its queue and skips beside it; open tells the hook before a call to another session
// that the controller still owns the run.
export type FinishHost = Pick<WatchHost, 'state' | 'ledger' | 'rpc' | 'save'> & {
  readonly open: () => boolean
  // Runs a change of the state with its save in the queue of the controller; the calls
  // to pi-subagents stay outside it. In the hook of a done run, which already runs in
  // the queue, it runs the change at once.
  readonly queued: (work: () => Promise<void>) => Promise<void>
}
// What the question channel gets: the writes of FinishHost and the answers of another
// session, taken as those of the form; accept is false for a prompt gone or answered.
export type ChannelHost = FinishHost & {
  // Starts work beside the queue; a failure of it pauses the run as one of the queue.
  readonly detached: (work: () => Promise<void>) => void
  // Queues a reply again as one that just came, so a close hands it over unhandled.
  readonly replay: (reply: PeerReply) => void
  readonly accept: (promptId: string, answers: Answers) => Promise<boolean>
  // Called in the work of the queue that changes the coordinator: a done run sends its
  // outcome right after that work. Only the host of a controller has it.
  readonly outcomeDue?: () => void
  // Carries out an action of another session once, the way of the command of its name.
  readonly act: (request: ActionRequest) => Promise<void>
}
export interface ActionRequest {
  readonly requestId: string
  // The session that asks, named in the ledger and in the contract.
  readonly sessionId: string
  readonly action: RunAction
  // Runs in the queue right before the change; an error of it refuses the action.
  readonly admit: (state: Readonly<RunState>) => void
}
// An action on its way through a command; saved: its outcome is in state.json. moved: a
// continue has lifted the pause or entered the waiting stage.
type Asked = ActionRequest & { saved: boolean, moved?: boolean }
// The questions of the run beyond the form of the regulation session. asked, answered
// and reopened run beside the queue of the controller, replied in it; they handle their
// own failures. Their peerAsk and peerCancel run outside the queue, a cancel once its
// ids are read in it; the stage effects and the outcome of the run still call
// pi-subagents in the queue.
export interface QuestionChannel {
  // A question set, a stage form or a pause was saved; the channel sends on what the
  // coordinator has to hear of.
  readonly asked: (host: ChannelHost, item: PeerItem) => Promise<void>
  // The core closed the item without an answer of the coordinator, such as by an answer
  // of the form or by continue; its request is saved in state.withdrawals.
  readonly answered: (host: ChannelHost, item: PeerItem) => Promise<void>
  readonly replied: (host: ChannelHost, reply: PeerReply) => Promise<void>
  // The regulation session opened again.
  readonly reopened: (host: ChannelHost) => Promise<void>
  // The controller starts: the requests a closed one of this process left on their way
  // become its own before any reply reaches it.
  readonly takeOver: (host: ChannelHost) => void
}
type Result = Pick<Completion, 'success' | 'state' | 'output' | 'error'>
function heldOf (result: Result): NonNullable<PendingRequest['held']> {
  const { success, state, output, error } = result
  return { success, state, output, ...(error === undefined ? {} : { error }) }
}
function schemas (): Map<string, JsonSchema> {
  const pairs = listAssignments()
    .map((item): [string, JsonSchema] => [`${item.stage}/${item.name}`, item.answer])
  return new Map(pairs)
}
// The model part of a file name: the id between the provider and the thinking level.
function modelPart (model: string): string {
  const id = model.slice(model.indexOf('/') + 1)
  const colon = id.lastIndexOf(':')
  return (colon > 0 ? id.slice(0, colon) : id).replace(/[^A-Za-z0-9._-]+/g, '-')
}
function requestKey (request: { runId: string, replyTo: string }): string {
  return JSON.stringify([request.runId, request.replyTo])
}
function message (error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
// told: the one who paused the run by a command needs no message about it.
function pauseOf (reason: string, told = false): Pause {
  const since = new Date().toISOString()
  if (told) return { since, reason }
  return { since, reason, ask: { id: randomUUID(), title: `пауза: ${reason}` } }
}
// Longer than the timeout of an RPC, so a hung call ends by itself first.
export const HANDOVER_MS = 65_000
// The longest a refused handover waits for its ledger line in a storage that may hang.
const REFUSAL_LINE_MS = 5_000

// undefined once the limit passes first; the promise goes on.
async function within<T> (promise: Promise<T>, limitMs: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<undefined>((resolve) => {
    const expire = (): void => { resolve(undefined) }
    timer = setTimeout(expire, limitMs) // DevSkim: ignore DS172411
  })
  try {
    return await Promise.race([promise, late])
  } finally {
    clearTimeout(timer)
  }
}

// Waits for the work of a closed controller and gives the replies it left unhandled.
type Release = () => Promise<PeerReply[]>

// A reload makes a new instance of this module: the closed controllers are kept in the
// process, by the run directory.
function closedRuns (): Map<string, Set<Release>> {
  const key = Symbol.for('mega-slam.closed-controllers')
  const holder = globalThis as { [key]?: Map<string, Set<Release>> }
  holder[key] ??= new Map()
  return holder[key]
}

// The messages no controller has handled, by run and request. Several sessions of the
// process may hear one message, each with a copy of its own.
function leftMessages (): Map<string, Map<string, PeerMessage>> {
  const key = Symbol.for('mega-slam.left-messages')
  const holder = globalThis as { [key]?: Map<string, Map<string, PeerMessage>> }
  holder[key] ??= new Map()
  return holder[key]
}

// Keeps messages for the next controller of the run.
export function leaveMessages (runDir: string, items: Iterable<PeerMessage>): void {
  const left = leftMessages().get(runDir) ?? new Map<string, PeerMessage>()
  for (const item of items) left.set(item.requestId, item)
  leftMessages().set(runDir, left)
}

// Gives each left message once, to the controller that has just started.
export function takeMessages (runDir: string): PeerMessage[] {
  const left = [...leftMessages().get(runDir)?.values() ?? []]
  leftMessages().delete(runDir)
  return left
}

// The supervisor requests no controller has asked the human about, by run.
function leftRequests (): Map<string, SupervisorRequest[]> {
  const key = Symbol.for('mega-slam.left-requests')
  const holder = globalThis as { [key]?: Map<string, SupervisorRequest[]> }
  holder[key] ??= new Map()
  return holder[key]
}

// Gives each left request once, to the controller that has just started.
export function takeRequests (runDir: string): SupervisorRequest[] {
  const left = leftRequests().get(runDir) ?? []
  leftRequests().delete(runDir)
  return left
}

// The files of a run have one owner: the next controller reads state.json only after the
// work of the closed ones has ended. Work over the limit keeps the run closed.
export async function takeOwnership (
  runDir: string, limitMs = HANDOVER_MS
): Promise<PeerReply[]> {
  const closed = closedRuns().get(runDir) ?? new Set<Release>()
  const replies: PeerReply[] = []
  for (const release of closed) {
    const left = await within(release(), limitMs)
    if (left === undefined) {
      const reason = 'прежний контроллер прогона не закончил работу за ' +
        `${String(limitMs / 1000)} с; открой сессию регламента заново`
      // A failed or hung line must neither replace the refusal nor hold it.
      const line = ledgerOf(join(runDir, 'ledger.md')).event(reason)
      await within(line.catch(() => undefined), REFUSAL_LINE_MS)
      throw new Error(reason)
    }
    closed.delete(release)
    replies.push(...left)
  }
  return replies
}
// The run controller: the state machine of the run in place of the orchestrator model.
// Every change of the run goes through one queue, so completions, commands and timers
// never interleave; forms wait for the human outside of it.
export class RunController {
  readonly ledger: Ledger
  private readonly state: RunState
  private readonly deps: ControllerDeps
  private readonly answerSchemas = schemas()
  private queue: Promise<unknown> = Promise.resolve()
  private readonly offs: Array<() => void> = []
  private timer: ReturnType<typeof setInterval> | undefined
  private readonly watchTimers: Array<ReturnType<typeof setInterval>> = []
  private readonly ticking = new Set<Watcher>()
  // A closed controller starts no work; the work its queue has goes to its end with its
  // writes before another controller takes the run over.
  private closed = false
  // True in the work of the queue, false in the work beside it.
  private readonly inQueue = new AsyncLocalStorage<boolean>()
  // The ledger lines on their way.
  private readonly writing = new Set<Promise<void>>()
  private showing = false
  // The run became done, was reopened done or changed its coordinator when done: the hook
  // goes once after the first operation that leaves the run settled, so the outcome has
  // the lines of every effect.
  private finishDue = false
  // Agents whose status is asked again by the timer after a restart.
  private readonly watch = new Set<string>()
  // Runs this controller interrupted for a watcher, a stop or a dropped request: only
  // after a restart does a run still running with the intent need the interrupt again.
  private readonly watchSent = new Set<string>()
  // Amendments already logged as waiting for an architect.
  private readonly waitingAmends = new Set<string>()
  // Amendments a busy architect already heard of by steer.
  private readonly steeredAmends = new Set<string>()
  // Replies of peer sessions whose work has not started: pi-subagents gives each once.
  private readonly unhandled = new Set<PeerReply>()
  // Messages of peer sessions whose work has not ended: pi-subagents gives each once.
  private readonly messages = new Set<PeerMessage>()
  // Supervisor requests whose question no save of the run has yet: pi-subagents gives
  // each once.
  private readonly requests = new Set<SupervisorRequest>()
  // The reply of the work of the queue: handled once a save stores what it did.
  private replying: PeerReply | undefined
  // A dropped question whose withdrawal goes once a save has stored it.
  private toWithdraw: PendingPrompt | undefined
  // Supervisor requests whose reply pi-subagents took: a repeat of one asks nothing.
  private readonly answeredRequests = new Set<string>()
  // The open forms by prompt: an answer of the coordinator closes its form.
  private readonly dismissals = new Map<string, AbortController>()
  // The timers of the resumes that wait for the session file of the agent.
  private readonly retries = new Map<string, ReturnType<typeof setTimeout>>()
  // Resolved once the start or the reconciliation of the run is in the queue: an action
  // of another session goes after it, as a command of the human does.
  private markBegun: () => void = () => undefined
  private readonly begun = new Promise<void>((resolve) => { this.markBegun = resolve })
  // The effects of the stage handler that runs now.
  private effects: StageEffect[] | undefined
  // Counts the steps the stages made and the replies handed to agents: an event or a
  // reply that got this far is handled, even when a later save fails, and must not go
  // there again.
  private accepted = 0
  // Counts the saves, so a drain can tell whether a failed effect reached state.json.
  private saves = 0
  // Question sets, forms and pauses the channel has not heard of: no save has them yet.
  private readonly untold = new Set<string>()
  constructor (state: RunState, deps: ControllerDeps) {
    this.state = state
    this.deps = deps
    const ledger = ledgerOf(join(state.runDir, 'ledger.md'), deps.now)
    this.ledger = {
      path: ledger.path,
      event: async (text) => {
        if (!this.writable()) return
        const line = ledger.event(text)
        this.writing.add(line)
        try {
          await line
        } finally {
          this.writing.delete(line)
        }
      }
    }
  }

  private writable (): boolean {
    return !this.closed || this.inQueue.getStore() === true
  }

  get snapshot (): Readonly<RunState> {
    return this.state
  }

  start (): void {
    this.offs.push(this.deps.rpc.onComplete((completion) => {
      void this.guarded(async () => { await this.onCompletion(completion) })
    }))
    this.offs.push(this.deps.rpc.onSupervisor((request) => {
      this.supervisorRequest(request)
    }))
    if (this.deps.questions !== undefined) {
      this.offs.push(this.deps.rpc.onPeerReply((reply) => { this.peerReply(reply) }))
      this.deps.questions.takeOver(this.channelHost())
    }
    if (this.deps.messages !== undefined) {
      this.offs.push(this.deps.rpc.onPeerMessage((item) => { this.peerMessage(item) }))
    }
    // The timer must not keep Pi or a test process alive on its own.
    this.timer = setInterval(() => {
      void this.guarded(async () => { await this.poll() })
    }, this.deps.pollMs ?? 60_000)
    this.timer.unref()
    for (const watcher of this.deps.watchers ?? []) {
      // A tick still waiting for its RPC skips the next one instead of queuing it.
      const timer = setInterval(() => {
        if (this.ticking.has(watcher)) return
        this.ticking.add(watcher)
        void this.guarded(async () => { await watcher.tick(this.watchHost()) })
          .finally(() => { this.ticking.delete(watcher) })
      }, watcher.periodMs)
      timer.unref()
      this.watchTimers.push(timer)
    }
  }

  peerReply (reply: PeerReply): void {
    const channel = this.deps.questions
    if (channel === undefined) return
    this.unhandled.add(reply)
    void this.guarded(async () => {
      this.replying = reply
      let handled = false
      try {
        await channel.replied(this.channelHost(), reply)
        handled = true
      } finally {
        this.replying = undefined
        if (handled || !this.closed) this.unhandled.delete(reply)
      }
    })
  }

  peerMessage (item: PeerMessage): void {
    const take = this.deps.messages
    if (take === undefined) return
    this.messages.add(item)
    this.detached(async () => {
      try {
        await take(this.channelHost(), item)
      } finally {
        if (!this.closed) {
          this.messages.delete(item)
          // A copy another session of the process kept must not be handled again.
          leftMessages().get(this.state.runDir)?.delete(item.requestId)
        }
      }
    })
  }

  // takeOwnership of the run waits for this controller and gets the replies left in its
  // queue. Its forms close: the next controller shows their questions.
  close (): void {
    if (this.closed) return
    this.closed = true
    for (const dismissal of this.dismissals.values()) dismissal.abort()
    for (const off of this.offs.splice(0)) off()
    if (this.timer !== undefined) clearInterval(this.timer)
    this.timer = undefined
    for (const timer of this.watchTimers.splice(0)) clearInterval(timer)
    for (const timer of this.retries.values()) clearTimeout(timer)
    this.retries.clear()
    const closed = closedRuns()
    const releases = closed.get(this.state.runDir) ?? new Set<Release>()
    closed.set(this.state.runDir, releases.add(async () => await this.release()))
  }

  private async release (): Promise<PeerReply[]> {
    let tail: Promise<unknown>
    do {
      tail = this.queue
      await tail
    } while (tail !== this.queue)
    await Promise.allSettled([...this.writing])
    leaveMessages(this.state.runDir, this.messages)
    const requests = leftRequests().get(this.state.runDir) ?? []
    leftRequests().set(this.state.runDir, [...requests, ...this.requests])
    return [...this.unhandled]
  }

  // Work of a command on the coordinator, beside the queue as that of the channel.
  async coordinate<T> (work: (host: ChannelHost) => Promise<T>): Promise<T> {
    return await work(this.channelHost())
  }

  // Waits until the queued work is done; tests and commands use it.
  async idle (): Promise<void> {
    await this.serial(async () => undefined)
  }

  // Work that starts after close does nothing.
  private async serial (work: () => Promise<void>): Promise<void> {
    const run = this.queue.then(async () => {
      if (!this.closed) await this.inQueue.run(true, work)
    })
    this.queue = run.catch(() => undefined)
    await run
  }

  // A failure of the regulation itself stops the run for the human instead of losing it.
  // The saved stage effects take place after the operation, so a failed effect cannot
  // undo the saved step that asked for it. The pause of a failure goes in the same step:
  // the next one must not take a completion as if the run went on.
  private async guarded (work: () => Promise<void>): Promise<void> {
    await this.serial(async () => {
      try {
        await work()
        // A closed controller leaves the queue to the one that takes the run over.
        if (!this.closed) await this.drainOutbox()
        if (!this.closed && this.finishDue && this.settled()) {
          this.finishDue = false
          await this.finish()
        }
      } catch (error) {
        await this.fail(error)
      }
    }).catch(() => undefined)
  }

  private async fail (error: unknown): Promise<void> {
    // A run already paused keeps its reason: only this text tells the human of the error.
    if (this.state.paused !== undefined) {
      this.deps.notify(`mega-slam: ошибка регламента в паузе: ${message(error)}`)
    }
    // The pause goes first: it stays in memory when the disk refuses the save and the
    // ledger, so continue takes the run up once the disk is back.
    await this.pauseRun(`ошибка регламента: ${message(error)}`).catch(() => {
      this.deps.notify(`mega-slam: пауза – ошибка регламента: ${message(error)}; ` +
        '/mega-slam continue продолжит')
    })
    await this.ledger.event(`ошибка регламента: ${message(error)}`)
  }

  private async save (): Promise<void> {
    // Only what this write holds: an item added while it runs waits for the next one.
    const telling = [...this.untold]
    await saveState(this.state)
    if (this.replying !== undefined) this.unhandled.delete(this.replying)
    this.saves++
    for (const id of telling) {
      if (this.untold.delete(id)) this.tell(id)
    }
    const dropped = this.toWithdraw
    if (dropped === undefined) return
    this.toWithdraw = undefined
    this.detached(async () => {
      await this.deps.questions?.answered(this.channelHost(), dropped)
    })
  }

  // ---- stages

  // Enters the first stage of a new run, or another stage for a run a test built.
  async begin (input: unknown, stageId: string = STAGE_ORDER[0]): Promise<void> {
    const entered = this.guarded(async () => { await this.enterStage(stageId, input) })
    this.markBegun()
    await entered
  }

  private context (): StageContext {
    return {
      state: this.state,
      ledger: this.ledger,
      catalog: this.deps.catalog,
      ui: this.deps.ui,
      request: async (spec) => {
        this.collect({ kind: 'request', stage: this.stageId(), spec })
      },
      ask: async (title, questions, tag) => {
        this.collect({ kind: 'ask', stage: this.stageId(), title, questions, tag })
      },
      prompt: async (title, tag) => {
        this.collect({ kind: 'prompt', stage: this.stageId(), title, tag })
      },
      retire: async (agentKey) => { this.collect({ kind: 'retire', agentKey }) },
      status: async (agentKey) => await this.agentStatus(agentKey),
      steer: async (agentKey, text) => await this.steerAgent(agentKey, text),
      update: (patch) => { Object.assign(this.state, patch) },
      markCommitted: () => { this.state.committed = true },
      notify: this.deps.notify
    }
  }

  private stageId (): string {
    return this.state.stage?.id ?? ''
  }

  private collect (effect: StageEffect): void {
    if (this.effects === undefined) throw new Error('a stage effect outside a handler')
    this.effects.push(effect)
  }

  // Runs a stage handler as one step of the run: its new data, its effects and the
  // event it handled reach state.json by one save; guarded does the effects after the
  // operation. A failed handler leaves none of its effects and changes.
  // settle changes the state with the accepted step, before the save that stores it.
  private async stageCall (
    call: (context: StageContext) => Promise<StageStep | undefined>,
    settle?: (step: StageStep | undefined) => void
  ): Promise<void> {
    const outer = this.effects
    const { setup, worktree, committed } = this.state
    const kept = { setup, worktree, committed }
    this.effects = []
    let step: StageStep | undefined
    let effects: StageEffect[]
    try {
      step = await call(this.context())
      effects = this.effects
      if (step?.kind === 'exit') this.checkExit(effects)
    } catch (error) {
      Object.assign(this.state, kept)
      throw error
    } finally {
      this.effects = outer
    }
    this.accepted++
    settle?.(step)
    if (step?.kind === 'exit') effects.push(...this.leave(effects))
    // In place: a drain running now goes on with what this handler added.
    const outbox = this.state.outbox ?? []
    outbox.push(...effects)
    this.state.outbox = outbox
    if (step === undefined) await this.save()
    else await this.apply(step)
  }

  // What the next stage would get answers for belongs to the stage that leaves: an exit
  // asks nothing new.
  private checkExit (effects: StageEffect[]): void {
    if (effects.some((effect) => effect.kind !== 'retire')) {
      throw new Error(`этап ${this.stageId()} вышел с запросами, вопросами или формами`)
    }
  }

  // What the leaving stage left open ends with its exit, in the same save: requests,
  // the effects still in the outbox and its forms would reach no stage. The agents keep
  // their sessions for later stages; an amendment goes back to wait for an architect.
  private leave (effects: StageEffect[]): StageEffect[] {
    const id = this.stageId()
    const stopped = new Set(effects.map((effect) =>
      effect.kind === 'retire' ? effect.agentKey : ''))
    const drops: StageEffect[] = []
    for (const record of Object.values(this.state.agents)) {
      const pending = record.pending
      // A stop under way ends as a stop, not as a dropped request.
      if (pending?.stage !== id || stopped.has(record.key)) continue
      if (record.intent === 'retire') continue
      const turn = pending.runId !== undefined && pending.interrupted !== true &&
        pending.asking !== true && pending.held === undefined && pending.stale !== true
      const titles = this.dropPrompts(record.key)
      const note = `${record.key}: запрос отброшен при выходе этапа` +
        (titles === '' ? '' : `, вопросы сняты: ${titles}`)
      if (turn || pending.unknownLaunch === true) {
        // The agent stays busy until its turn ends, even when the interrupt fails, and
        // a launch of unknown outcome stays one until the session or the human tells.
        record.intent = 'drop'
        drops.push({ kind: 'drop', note, agentKey: record.key })
      } else {
        record.pending = undefined
        drops.push({ kind: 'drop', note })
      }
    }
    const outbox = this.state.outbox ?? []
    const queued = outbox.filter((effect) => effect.kind !== 'retire' &&
      effect.kind !== 'drop' && effect.stage === id)
    for (const effect of queued) outbox.splice(outbox.indexOf(effect), 1)
    if (queued.length > 0) {
      const note = `этап ${id}: снято ждавших эффектов при выходе: ` +
        String(queued.length)
      drops.push({ kind: 'drop', note })
    }
    const forms = this.state.prompts.filter((item) =>
      item.target.kind === 'stage' && item.target.stage === id)
    this.drop(forms)
    for (const form of forms) {
      const note = `вопрос снят при выходе этапа: ${form.title}`
      drops.push({ kind: 'drop', note })
    }
    return drops
  }

  // Does the saved effects in order. Each effect leaves the outbox before it runs, so
  // the first save of the effect stores both. A paused run does none, and a request to
  // an agent with a request out waits for its answer. The search starts over after
  // each effect, since a stop drops the requests waiting for its agent.
  private async drainOutbox (): Promise<void> {
    const outbox = this.state.outbox
    if (outbox === undefined) return
    while (this.state.paused === undefined && !this.closed) {
      const index = outbox.findIndex((effect) => effect.kind !== 'request' ||
        this.state.agents[this.keyOf(effect.spec)]?.pending === undefined)
      if (index < 0) break
      const effect = outbox[index]
      outbox.splice(index, 1)
      const saves = this.saves
      const prompts = new Set(this.state.prompts)
      try {
        await this.doEffect(effect)
      } catch (error) {
        // An effect that reached state.json is done for a restart too; only one that
        // failed before its first save goes back.
        if (this.saves === saves) {
          outbox.splice(index, 0, effect)
          // What it added would stay beside the effect that adds it again.
          this.state.prompts = this.state.prompts.filter((item) => prompts.has(item))
        }
        throw error
      }
    }
    if (outbox.length === 0) {
      this.state.outbox = undefined
      await this.save()
    }
  }

  private async doEffect (effect: StageEffect): Promise<void> {
    if (effect.kind === 'request') {
      const record = this.state.agents[this.keyOf(effect.spec)]
      if (record?.retired === true && effect.spec.fresh !== true &&
        effect.spec.revive !== true) {
        // The save of the pause takes the effect out for good: it would fail again on
        // every continue.
        await this.pauseRun(`этап ${effect.stage} запросил остановленного агента ` +
          `${record.key} без fresh или revive, запрос отброшен`)
        return
      }
      await this.request(effect.spec, effect.stage)
    } else if (effect.kind === 'ask') {
      const target: PromptTarget = { kind: 'stage', stage: effect.stage, tag: effect.tag }
      await this.addQuestions(effect.title, effect.questions, target)
    } else if (effect.kind === 'prompt') {
      const target: PromptTarget = { kind: 'stage', stage: effect.stage, tag: effect.tag }
      await this.addPrompt({ title: effect.title, target })
    } else if (effect.kind === 'drop') {
      await this.ledger.event(effect.note)
      const record = this.state.agents[effect.agentKey ?? '']
      if (record !== undefined) await this.interruptDrop(record)
    } else {
      await this.retire(effect.agentKey)
    }
  }

  // Only the run this interrupt ends is taken for it; a failed one leaves any later
  // interrupted completion to the Stop of the human.
  private async interruptDrop (record: AgentRecord): Promise<void> {
    const pending = record.pending
    if (record.intent !== 'drop' || pending?.runId === undefined) return
    pending.dropFor = pending.runId
    await this.save()
    // A second interrupt of the turn could fail and take its end for a Stop.
    if (this.watchSent.has(pending.runId) || await this.interrupt(record)) {
      this.awaitEnd(record)
      return
    }
    pending.dropFor = undefined
    await this.save()
  }

  // The interrupt is out: the timer asks the session if its completion never comes.
  private awaitEnd (record: AgentRecord): void {
    const runId = record.pending?.runId
    if (runId !== undefined) this.watchSent.add(runId)
    this.watch.add(record.key)
  }

  private async enterStage (id: string, input: unknown): Promise<void> {
    const stage = this.deps.stages[id]
    if (stage === undefined) {
      this.state.phase = 'waiting'
      this.state.next = { id, input }
      this.state.stage = undefined
      await this.save()
      await this.ledger.event(`готов к этапу ${id}, модуль этапа не зарегистрирован`)
      this.deps.notify(`mega-slam: прогон готов к этапу ${id}; модуля этапа нет`)
      return
    }
    // The entry reaches state.json with the first step of the stage.
    this.state.phase = 'stage'
    this.state.next = undefined
    this.state.stage = { id, data: undefined }
    try {
      await this.ledger.event(`этап ${id}: вход`)
      await this.stageCall(async (context) => await stage.enter(context, input))
    } catch (error) {
      // A failed entry leaves the run waiting for the stage: continue enters it again.
      if (this.state.stage?.id === id && this.state.stage.data === undefined) {
        this.state.phase = 'waiting'
        this.state.next = { id, input }
        this.state.stage = undefined
      }
      throw error
    }
  }

  private async apply (step: StageStep): Promise<void> {
    const current = this.state.stage
    if (current === undefined) return
    if (step.kind === 'continue') {
      current.data = step.data
      await this.save()
      return
    }
    this.state.results[current.id] = step.result
    const index = (STAGE_ORDER as readonly string[]).indexOf(current.id)
    const next = STAGE_ORDER[index + 1]
    // The stage is over before the writes of its exit: when one of them fails, continue
    // enters the next stage or sends the outcome of the done run.
    this.state.stage = undefined
    if (next === undefined) {
      this.state.phase = 'done'
      this.finishDue = true
    } else {
      this.state.phase = 'waiting'
      this.state.next = { id: next, input: step.result }
    }
    try {
      await this.ledger.event(`этап ${current.id}: выход`)
    } finally {
      // Continue goes on from the next stage and does not come back to this commit.
      await this.commit()
    }
    if (next === undefined) await this.save()
    else await this.enterStage(next, step.result)
  }

  private async dispatch (
    stageId: string,
    call: (stage: Stage, context: StageContext, data: unknown) =>
    Promise<StageStep | undefined>
  ): Promise<void> {
    const current = this.state.stage
    const stage = this.deps.stages[stageId]
    if (current?.id !== stageId || stage === undefined) {
      await this.ledger.event(`событие этапа ${stageId} вне этапа – пропущено`)
      await this.save()
      return
    }
    await this.stageCall(async (context) => await call(stage, context, current.data))
  }

  private async commit (): Promise<void> {
    try {
      await commitRunDir(this.state.runDir, { specsRepo: this.state.specsRepo })
    } catch (error) {
      await this.ledger.event(`коммит каталога прогона не удался: ${message(error)}`)
    }
  }

  // No effect waits in the outbox, for continue or for the turn end of an agent the
  // exit stopped or whose request it dropped.
  private settled (): boolean {
    return (this.state.outbox ?? []).length === 0 && this.state.paused === undefined &&
      Object.values(this.state.agents).every((record) => record.intent === undefined)
  }

  private async finish (): Promise<void> {
    if (this.deps.finished === undefined) return
    await this.deps.finished({
      ...this.watchHost(),
      ...this.hostWrites(),
      open: () => !this.closed,
      queued: async (work) => { await work() }
    })
  }

  private channelHost (): ChannelHost {
    return {
      ...this.watchHost(),
      ...this.hostWrites(),
      open: () => !this.closed,
      queued: async (work) => { await this.guarded(work) },
      detached: (work) => { this.detached(work) },
      replay: (reply) => { this.peerReply(reply) },
      accept: async (promptId, answers) =>
        await this.acceptReply(promptId, { kind: 'answers', answers, by: 'coordinator' }),
      outcomeDue: () => { if (this.state.phase === 'done') this.finishDue = true },
      act: async (request) => { await this.act(request) }
    }
  }

  private hostWrites (): Pick<FinishHost, 'ledger' | 'save'> {
    return {
      ledger: this.ledger,
      save: async () => { if (this.writable()) await this.save() }
    }
  }

  // ---- agents

  private keyOf (spec: RequestSpec): string {
    const base = `${spec.role}/${spec.model}`
    return spec.slot === undefined ? base : `${base}#${spec.slot}`
  }

  private async request (spec: RequestSpec, stage = this.stageId()): Promise<void> {
    const key = this.keyOf(spec)
    const record = this.state.agents[key] ?? {
      key, role: spec.role, model: spec.model, runIds: [], notes: []
    }
    this.state.agents[key] = record
    if (record.pending !== undefined) throw new Error(`${key} already has a request`)
    if (spec.fresh === true) {
      record.sessionKey = undefined
      record.sessionByRun = undefined
      record.retired = undefined
    }
    // A stopped agent goes on in its own session.
    if (spec.revive === true) record.retired = undefined
    if (record.retired === true) throw new Error(`${key} is stopped`)
    const ref = {
      stage: spec.template.stage,
      name: spec.template.name,
      variant: this.state.setup?.variant ?? DEFAULT_VARIANT
    }
    const data: Record<string, string> = { ...spec.data }
    const core: Record<string, string | undefined> = {
      wt_dir: this.state.worktree?.wtDir, run_dir: this.state.runDir, extra_dirs: 'нет'
    }
    for (const field of await assignmentFields(ref)) {
      const value = core[field]
      if (!Object.hasOwn(data, field) && value !== undefined) data[field] = value
    }
    const assignment = await buildAssignment({ ...ref, data })
    const text = spec.preface === undefined
      ? assignment
      : `${spec.preface}\n\n${assignment}`
    this.state.counters.assignments++
    const stageNo = spec.stageNo ?? STAGE_NUMBERS[spec.template.stage] ?? '0'
    const path = join(this.state.runDir, `assignment-${spec.role}-${stageNo}-` +
      `${pad2(this.state.counters.assignments)}-${modelPart(spec.model)}.md`)
    await writeFileAtomic(path, text)
    const compact = spec.compact !== undefined && record.sessionKey !== undefined &&
      this.deps.toolNames().includes('compact_context')
    const body = compact ? MESSAGES.compact(spec.compact ?? '', path) : text
    record.pending = {
      operationId: randomUUID(),
      stage,
      purpose: spec.purpose,
      answer: spec.template,
      assignmentPath: path,
      sentAt: new Date().toISOString(),
      corrections: 0,
      failures: 0,
      // Saved unsent: a restart before the call sends this very message.
      message: body,
      unsent: true
    }
    try {
      await this.save()
    } catch (error) {
      // The effect or the amendment behind the request asks for it again on continue.
      record.pending = undefined
      this.state.counters.assignments--
      throw error
    }
    if (spec.compact !== undefined && !compact && record.sessionKey !== undefined) {
      await this.ledger.event(`${key}: compact_context нет в профиле – без сжатия`)
    }
    await this.send(record, body)
  }

  // Sends the message to the persistent session of the agent, spawning it the first
  // time; never a second message while one is out, as pi-subagents may lose the wait.
  private async send (record: AgentRecord, text: string): Promise<void> {
    const pending = record.pending
    if (pending === undefined) return
    const body = record.notes.length > 0 ? MESSAGES.notes(record.notes) + text : text
    // Saved before the call: a restart from here on sees a launch of unknown outcome
    // and repeats this message, never an older one.
    pending.message = text
    pending.runId = undefined
    // A refusal of a busy session defers the message again; a crash during the call
    // leaves a launch of unknown outcome, which only a check or the human repeats.
    pending.deferred = undefined
    pending.deferredWatch = undefined
    pending.unsent = undefined
    try {
      await this.save()
    } catch (error) {
      // No call was made: continue sends this very message.
      pending.unsent = true
      throw error
    }
    // The launch counts from the call: an event of the run may come before its reply.
    const sentAt = (this.deps.now?.() ?? new Date()).toISOString()
    let launch: Launch
    try {
      launch = record.sessionKey === undefined
        ? await this.deps.rpc.spawn(agentName(record.role), body, record.model)
        : await this.deps.rpc.resume(record.sessionKey, body)
    } catch (error) {
      await this.sendFailed(record, text, error)
      return
    }
    // From here on the turn is under way: a failure is no failed launch. The terminal
    // controls a child by its latest run, pi-web by its session.
    record.sessionKey = launch.sessionKey
    record.sessionByRun = launch.sessionKey === launch.runId ? true : undefined
    this.accepted++
    record.notes = []
    pending.runId = launch.runId
    pending.launchedAt = sentAt
    // The intent of a watcher belongs to the run it named, not to the new one.
    pending.watchFor = undefined
    pending.stale = undefined
    pending.unknownLaunch = undefined
    pending.missingSince = undefined
    record.runIds.push(launch.runId)
    await this.save()
    await this.ledger.event(
      `${record.key}: запуск ${launch.runId}, ${basename(pending.assignmentPath)}`)
  }

  private async sendFailed (
    record: AgentRecord, text: string, error: unknown
  ): Promise<void> {
    const pending = record.pending
    if (pending === undefined) return
    // The path of the session file is in the refusal: its words must not read as a busy
    // session.
    if (error instanceof RpcError && !error.message.includes(NO_SESSION_FILE) &&
      /running|steer|busy/i.test(error.message)) {
      // A human turn in the session of the agent: the request waits until it is idle.
      // The session is there: a wait for its file is over.
      pending.deferred = text
      pending.missingSince = undefined
      await this.save()
      await this.ledger.event(`${record.key}: сессия занята, запрос отложен`)
      return
    }
    // A reply without a run id may follow a launch that started all the same.
    if (error instanceof RpcError &&
      (error.code === 'timeout' || error.code === 'bad_reply')) {
      // The launch may have started: no second one until the human decides.
      pending.stale = true
      pending.unknownLaunch = true
      pending.missingSince = undefined
      // The message may be in: only the check of retry sends it again.
      this.accepted++
      await this.save()
      const cause = error.code === 'timeout' ? 'нет ответа pi-subagents' : error.message
      await this.pauseRun(`${record.key}: неизвестен исход запуска, ${cause}`)
      return
    }
    if (error instanceof RpcError && error.message.includes(NO_SESSION_FILE) &&
      pending.watchFor !== undefined && await this.awaitSessionFile(record, text)) return
    await this.giveUp(record, `pi-subagents: ${message(error)}`, 'launch')
  }

  // The resume of a turn a watcher interrupted waits for the session file of the child:
  // deferred as for a busy session, sent again by a timer of its own, by the poll once
  // no timer waits.
  private async awaitSessionFile (record: AgentRecord, text: string): Promise<boolean> {
    const pending = record.pending
    if (pending === undefined) return false
    const now = this.deps.now?.() ?? new Date()
    const first = pending.missingSince === undefined
    const since = pending.missingSince ?? now.toISOString()
    if (now.getTime() - Date.parse(since) >= RESUME_WAIT_MS) {
      pending.missingSince = undefined
      return false
    }
    pending.missingSince = since
    pending.deferred = text
    await this.save()
    if (first) {
      await this.ledger.event(
        `${record.key}: файла сессии ещё нет, продолжение отложено`)
    }
    this.retryLater(record.key)
    return true
  }

  // One timer per agent: the poll leaves the resume to it while it waits.
  private retryLater (key: string): void {
    if (this.retries.has(key)) return
    const timer = setTimeout(() => { // DevSkim: ignore DS172411
      void this.guarded(async () => {
        this.retries.delete(key)
        await this.sendDeferred(key)
      })
    }, RESUME_RETRY_MS)
    timer.unref()
    this.retries.set(key, timer)
  }

  // The deferred message of the agent, unless a pause or the human holds it.
  private async sendDeferred (key: string): Promise<void> {
    const record = this.state.agents[key] as AgentRecord | undefined
    const pending = record?.pending
    if (this.closed || this.state.paused !== undefined || record === undefined ||
      pending?.deferred === undefined || pending.stale === true) return
    const watched = pending.deferredWatch === true
    const waiting = pending.missingSince !== undefined
    await this.send(record, pending.deferred)
    if (!watched) return
    // A retry that still finds no session file keeps the lines of the first refusal.
    const after = record.pending
    if (waiting && after?.deferred !== undefined && after.missingSince !== undefined) {
      after.deferredWatch = true
      await this.save()
      return
    }
    await this.watchOutcome(record)
  }

  private recordOf (runId: string): AgentRecord | undefined {
    return Object.values(this.state.agents)
      .find((record) => record.pending?.runId === runId)
  }

  private async onCompletion (completion: Completion): Promise<void> {
    const record = this.recordOf(completion.runId)
    const pending = record?.pending
    if (record === undefined || pending === undefined) return
    // The turn ended: the timer has nothing to ask its session about.
    this.watch.delete(record.key)
    // A repeat of the completion whose questions wait for the human brings nothing new.
    if (pending.asking === true) {
      await this.ledger.event(
        `${record.key}: повтор завершения хода с вопросами пропущен`)
      return
    }
    if (record.intent === 'retire') {
      await this.endStop(record,
        completion.interrupted ? '' : ', итог законченного хода отброшен')
      return
    }
    if (record.intent === 'drop') {
      // The pause goes first, so the freed agent gets nothing new before continue.
      const own = [pending.dropFor, pending.watchFor].includes(completion.runId)
      if (completion.interrupted && !own) {
        await this.pauseRun(`${record.key}: ход прерван человеком (Stop)`)
      }
      await this.endDrop(record, 'итог хода снятого запроса отброшен')
      return
    }
    const result = completion.interrupted ? undefined : completion
    await this.afterTurn(record, async () => {
      await this.turnEnded(record, pending, completion)
    }, result)
  }

  // The turn is over and no event tells of it again: work that fails before the next
  // message to the agent leaves the result, or the interrupted turn, for continue.
  private async afterTurn (
    record: AgentRecord, work: () => Promise<void>, result?: Result
  ): Promise<void> {
    const pending = record.pending
    if (pending === undefined) return
    const { runId, corrections, failures } = pending
    try {
      await work()
    } catch (error) {
      if (record.pending === pending && pending.runId === runId &&
        pending.asking !== true && pending.stale !== true) {
        Object.assign(pending, { corrections, failures })
        if (result === undefined) pending.interrupted = true
        else pending.held = heldOf(result)
      }
      throw error
    }
  }

  private async turnEnded (
    record: AgentRecord, pending: PendingRequest, completion: Completion
  ): Promise<void> {
    // The interrupt of a watcher is the regulation's own; in a pause its turn waits for
    // continue like the turns the pause interrupted. The intent stays until a new
    // launch, so a restart gives an agent a watcher took over back to it.
    const watched = completion.interrupted && pending.watchFor === completion.runId
    if (watched && this.state.paused === undefined) {
      pending.pauseFor = undefined
      await this.watchInterrupted(record)
      return
    }
    pending.watchFor = undefined
    if (watched) {
      pending.pauseFor = completion.runId
      await this.ledger.event(`${record.key}: ход прерван надзором в паузе`)
    }
    // Only the run the pause interrupted counts as interrupted by the regulation, so a
    // later Stop of the human is never taken for it.
    const ours = pending.pauseFor === completion.runId
    pending.pauseFor = undefined
    if (completion.interrupted) {
      await this.ledger.event(`${record.key}: ход прерван${ours ? ' паузой' : ''}`)
      if (ours && this.state.paused === undefined) {
        // The run went on before the interrupt of its pause landed.
        await this.resumeTurn(record)
        return
      }
      pending.interrupted = true
      await this.save()
      if (!ours) await this.pauseRun(`${record.key}: ход прерван человеком (Stop)`)
      return
    }
    // An answer kept from before a restart may be in the inbox before the
    // reconciliation pauses the run: the next one must not take its place.
    if (this.state.paused !== undefined || this.state.inbox !== undefined) {
      pending.held = heldOf(completion)
      await this.save()
      return
    }
    await this.handleResult(record, completion)
  }

  private async handleResult (record: AgentRecord, result: Result): Promise<void> {
    const pending = record.pending
    if (pending === undefined) return
    if (!result.success) {
      pending.failures++
      const reason = result.error ?? result.state
      await this.ledger.event(`${record.key}: ход не удался (${reason})`)
      if (pending.failures > MAX_FAILURES) {
        await this.giveUp(record, reason, 'model')
        return
      }
      await this.send(record, MESSAGES.failure(reason))
      return
    }
    const name = `${pending.answer.stage}/${pending.answer.name}`
    const schema = this.answerSchemas.get(name)
    if (schema === undefined) throw new Error(`no answer schema for ${name}`)
    const reply = readReply(result.output, schema)
    if (reply.kind === 'invalid') {
      pending.corrections++
      await this.ledger.event(
        `${record.key}: ответ не по схеме: ${reply.problems.join('; ')}`)
      if (pending.corrections > MAX_CORRECTIONS) {
        await this.giveUp(record,
          `ответ не по схеме ${String(pending.corrections)} раз`, 'model')
        return
      }
      await this.send(record, MESSAGES.correction(reply.problems))
      return
    }
    if (reply.kind === 'questions') {
      // The mark and the form reach state.json by one save: a crash before it finds the
      // turn ended unseen and asks for it again, never a mark without its form.
      await this.addQuestions(`Вопросы агента ${record.key}`, reply.questions,
        { kind: 'agent', agentKey: record.key }, () => { pending.asking = true })
      return
    }
    record.pending = undefined
    const answer: AgentAnswer = {
      agentKey: record.key,
      role: record.role,
      model: record.model,
      purpose: pending.purpose,
      value: reply.value,
      text: result.output
    }
    this.state.inbox = { stage: pending.stage, answer }
    await this.save()
    await this.ledger.event(`${record.key}: ответ принят (${pending.purpose})`)
    await this.deliverInbox()
    await this.deliverAmends()
  }

  // Hands the accepted answer to its stage; state.json keeps it until the stage is done
  // with it, and a stage left meanwhile skips it. The answer leaves the state before
  // the stage runs, so the first save of the stage stores both together and a restart
  // never hands the same answer to a stage that already acted on it.
  private async deliverInbox (): Promise<void> {
    const inbox = this.state.inbox
    if (inbox === undefined) return
    this.state.inbox = undefined
    // The amendment leaves the queue with the answer of the architect to it.
    const amend = inbox.answer.purpose === AMEND_PURPOSE
      ? this.state.amends.shift()
      : undefined
    const accepted = this.accepted
    try {
      if (inbox.answer.purpose === AMEND_PURPOSE) {
        await this.onAmendAnswer(inbox.stage, inbox.answer.value)
      } else if (inbox.stage === WATCH_STAGE) {
        await this.watchAnswered(inbox.answer)
      } else {
        await this.dispatch(inbox.stage, async (stage, context, data) =>
          await stage.onAnswer(context, data, inbox.answer))
      }
    } catch (error) {
      if (this.accepted === accepted) {
        this.state.inbox = inbox
        if (amend !== undefined) this.state.amends.unshift(amend)
      }
      throw error
    }
    // A reload during the answer of a watcher leaves state.json to the new controller.
    if (inbox.stage === WATCH_STAGE && this.closed) return
    await this.save()
  }

  // The core gave up on the request: the stage decides, otherwise the run stops for the
  // human and /mega-slam continue sends the assignment again.
  private async giveUp (
    record: AgentRecord, reason: string, kind: AgentFailure['kind']
  ): Promise<void> {
    const pending = record.pending
    if (pending === undefined) return
    const onFailure = this.deps.stages[pending.stage]?.onFailure
    const current = this.state.stage
    // An amendment stays queued until the architect answers it, so its failure waits
    // for the human: a decision of the stage would only send it again.
    if (onFailure !== undefined && current?.id === pending.stage &&
      pending.purpose !== AMEND_PURPOSE) {
      const decision = { taken: false }
      const failure = { agentKey: record.key, purpose: pending.purpose, reason, kind }
      // The failed request is no open request of the stage to a decision that exits;
      // it ends with an accepted decision, in the same save, and stays otherwise.
      record.pending = undefined
      try {
        await this.stageCall(
          async (context) => await onFailure(context, current.data, failure),
          (step) => {
            if (step === undefined) record.pending = pending
            decision.taken = step !== undefined
          })
      } catch (error) {
        if (!decision.taken) {
          record.pending = pending
          // A refused launch has no result to bring the failure back to the stage:
          // continue sends the message again.
          if (pending.runId === undefined && pending.stale !== true) pending.unsent = true
        }
        throw error
      }
      if (decision.taken) return
    }
    pending.stale = true
    await this.save()
    await this.pauseRun(`${record.key}: ${reason}`)
  }

  private async retire (agentKey: string): Promise<void> {
    const record = this.state.agents[agentKey]
    if (record === undefined) return
    const pending = record.pending
    // A request the stage left for the agent would only fail on a stopped agent; it
    // leaves the outbox in the first save of the stop, the one that records the stop.
    const outbox = this.state.outbox ?? []
    const queued = outbox.filter((effect) =>
      effect.kind === 'request' && this.keyOf(effect.spec) === agentKey)
    for (const effect of queued) outbox.splice(outbox.indexOf(effect), 1)
    const unqueued = queued.length === 0
      ? ''
      : `, ждавших запросов снято: ${String(queued.length)}`
    // Only a turn in progress has something to interrupt; an agent waiting for the
    // human or for continue is stopped at once.
    const busy = pending?.runId !== undefined && pending.interrupted !== true &&
      pending.asking !== true && pending.held === undefined && pending.stale !== true &&
      record.sessionKey !== undefined
    if (busy) {
      record.intent = 'retire'
      await this.save()
      // Before the ledger: check sends the interrupt a refused line held back.
      this.watch.add(agentKey)
      if (unqueued !== '') await this.ledger.event(`${agentKey}: остановка${unqueued}`)
      if (await this.interrupt(record)) {
        this.awaitEnd(record)
        return
      }
      this.watch.delete(agentKey)
      record.intent = undefined
      await this.ledger.event(`${agentKey}: итог его хода будет отброшен`)
    }
    // A launch of unknown outcome may be running. pi-web interrupts it by its session on
    // the chance, and its completion finds no request; a spawn and a terminal resume
    // named their run only in the lost reply, so the human stops it.
    const hidden = pending?.unknownLaunch === true &&
      (record.sessionKey === undefined || record.sessionByRun === true ||
        !await this.interrupt(record))
    const lost = pending?.held !== undefined
      ? ', отложенный итог хода отброшен'
      : pending?.interrupted === true ? ', прерванный ход не продолжен' : ''
    await this.endStop(record, `${lost}${busy ? '' : unqueued}`, hidden
      ? `${agentKey}: остановлен, но его запуск неизвестного исхода мог начаться; ` +
        'останови его в pi-web или в списке агентов pi-subagents'
      : undefined, !busy && pending?.unknownLaunch !== true)
  }

  // A stop ends here: at once, with the turn it interrupted or with its session found
  // idle on a restart. ended is false when the turn may go on: a failed interrupt or a
  // launch of unknown outcome, even one interrupted by its session.
  private async endStop (
    record: AgentRecord, note: string, pause?: string, ended = true
  ): Promise<void> {
    const stage = record.pending?.stage
    record.intent = undefined
    record.pending = undefined
    record.retired = true
    const titles = this.dropPrompts(record.key)
    // The pause goes into the save of the stop: a crash between two saves would leave
    // a hidden launch with neither its request nor a pause for the human.
    const paused = this.state.paused === undefined ? pause : undefined
    if (paused !== undefined) this.setPause(paused)
    // The stop waits in the state for the stage that asked the agent, as an accepted
    // answer does: the save of the stop keeps it, and a failed hook leaves it there.
    if (stage !== undefined && this.hears(stage)) {
      const stop = { stage, agentKey: record.key, ended }
      this.state.stops = [...this.state.stops ?? [], stop]
    }
    await this.save()
    await this.ledger.event(`${record.key}: остановлен${note}` +
      (titles === '' ? '' : `, вопросы сняты: ${titles}`))
    if (paused !== undefined) await this.announcePause(paused)
    if (paused !== undefined) await this.watchPaused()
    await this.deliverStops()
  }

  // Only the current stage that declares the hook hears that its agent stopped.
  private hears (stageId: string): boolean {
    return this.state.stage?.id === stageId &&
      this.deps.stages[stageId]?.onAgentStopped !== undefined
  }

  // Hands the stops to their stages, as deliverInbox an answer: a stop leaves the state
  // before its stage runs, so the save of the stage stores both, and a failed stage
  // puts it back for continue.
  private async deliverStops (): Promise<void> {
    while (this.state.paused === undefined) {
      const [stop, ...rest] = this.state.stops ?? []
      if (stop === undefined) return
      this.state.stops = rest.length === 0 ? undefined : rest
      const accepted = this.accepted
      try {
        await this.dispatch(stop.stage, async (stage, context, data) =>
          await stage.onAgentStopped?.(context, data, stop.agentKey, stop.ended))
      } catch (error) {
        if (this.accepted === accepted) {
          this.state.stops = [stop, ...this.state.stops ?? []]
        }
        throw error
      }
    }
  }

  // A request dropped by the exit of its stage ends with its turn or with its session
  // found idle; the result is not taken and nothing is sent again.
  private async endDrop (record: AgentRecord, note: string): Promise<void> {
    record.intent = undefined
    record.pending = undefined
    this.dropPrompts(record.key)
    await this.save()
    await this.ledger.event(`${record.key}: ${note}`)
    // An amendment the dropped request held waits for the now free architect.
    await this.deliverAmends()
  }

  // The prompts that only the agent's request could use: its questions, its supervisor
  // contacts and the question to launch it again. Returns their titles.
  private dropPrompts (agentKey: string): string {
    const dropped = this.state.prompts.filter((item) =>
      item.target.kind !== 'stage' && item.target.agentKey === agentKey)
    this.drop(dropped)
    return dropped.map((item) => item.title).join('; ')
  }

  // A question of the coordinator dropped with its prompt is withdrawn: its id goes into
  // the same save, and the cancel follows that save outside the queue.
  private drop (dropped: PendingPrompt[]): void {
    this.state.prompts = this.state.prompts.filter((item) => !dropped.includes(item))
    for (const prompt of dropped) {
      // An open form would ask for nothing and hold back the forms after it.
      const dismissal = this.dismissals.get(prompt.id)
      if (dismissal !== undefined) {
        dismissal.abort()
        this.deps.notify(`mega-slam: вопрос «${prompt.title}» снят`)
      }
      // The channel hears of every closed question, also of one it never got an id for.
      this.toWithdraw = prompt
      const peer = prompt.peer
      if (peer?.requestId === undefined) continue
      this.state.withdrawals = [...(this.state.withdrawals ?? []), peer.requestId]
      peer.requestId = undefined
    }
  }

  private async interrupt (record: AgentRecord): Promise<boolean> {
    try {
      await this.deps.rpc.interrupt(record.sessionKey ?? '')
      return true
    } catch (error) {
      await this.ledger.event(`${record.key}: interrupt не удался: ${message(error)}`)
      return false
    }
  }

  private watchHost (): WatchHost {
    return {
      state: this.state,
      ledger: {
        path: this.ledger.path,
        event: async (text) => { await this.watchEvent(text) }
      },
      rpc: this.deps.rpc,
      now: () => this.deps.now?.() ?? new Date(),
      save: async () => { await this.watchSave() },
      interrupt: async (agentKey) => await this.interruptForWatch(agentKey),
      request: async (spec) => { await this.requestForWatch(spec) },
      pause: async (reason) => { await this.pauseForWatch(reason) }
    }
  }

  // The writes of the watchers: a reload may close the controller at any await, and a
  // closed one skips them, so the watcher of the next one starts from a consistent state.
  private async watchSave (): Promise<void> {
    if (!this.closed) await this.save()
  }

  private async watchEvent (text: string): Promise<void> {
    if (!this.closed) await this.ledger.event(text)
  }

  // The intent goes to state.json before the interrupt, as pauseFor does for a pause.
  private async interruptForWatch (agentKey: string): Promise<boolean> {
    const record = this.state.agents[agentKey]
    const pending = record?.pending
    if (this.closed || record === undefined || pending?.runId === undefined ||
      this.state.paused !== undefined || record.intent !== undefined ||
      pending.asking === true || pending.interrupted === true ||
      pending.held !== undefined || pending.stale === true ||
      [pending.watchFor, pending.pauseFor, pending.dropFor].includes(pending.runId)) {
      return false
    }
    const runId = pending.runId
    pending.watchFor = runId
    await this.watchSave()
    await this.watchEvent(`${record.key}: надзор прерывает ход ${runId}`)
    // The reloaded run interrupts the turn itself if the saved intent asks for it.
    if (this.closed) return false
    let failure: string | undefined
    try {
      await this.deps.rpc.interrupt(record.sessionKey ?? '')
    } catch (error) {
      failure = message(error)
    }
    // A reloaded run has its own state, which a late reply must not overwrite.
    if (this.closed) return false
    if (failure === undefined) {
      this.watchSent.add(runId)
      // The timer asks the session if the completion of the interrupt never comes.
      this.watch.add(record.key)
      return true
    }
    await this.watchEvent(`${record.key}: interrupt не удался: ${failure}`)
    pending.watchFor = undefined
    await this.watchSave()
    return false
  }

  private async watchInterrupted (record: AgentRecord): Promise<void> {
    await this.ledger.event(`${record.key}: ход прерван надзором`)
    await this.takeUpTurn(record)
  }

  // Also for continue: the end of the turn may have come in a pause, or a refused line
  // may have cut the watcher off before it saw that a stop had ended the turn.
  private async takeUpTurn (record: AgentRecord): Promise<void> {
    for (const watcher of this.deps.watchers ?? []) {
      if (await watcher.interrupted?.(this.watchHost(), record.key) === true) return
    }
    // A reload may close the controller while a watcher asks about the agent; the
    // reloaded run takes the turn up from its saved intent.
    if (this.closed) return
    await this.resumeTurn(record)
  }

  // Saved like the effects of a stage handler: the drain after the operation sends it
  // once the agent is free.
  private async requestForWatch (spec: RequestSpec): Promise<void> {
    if (this.closed) return
    const outbox = this.state.outbox ?? []
    outbox.push({ kind: 'request', stage: WATCH_STAGE, spec })
    this.state.outbox = outbox
    await this.watchSave()
  }

  private async pauseForWatch (reason: string): Promise<void> {
    if (!this.closed) await this.pauseRun(reason)
  }

  private async watchAnswered (answer: AgentAnswer): Promise<void> {
    for (const watcher of this.deps.watchers ?? []) {
      if (await watcher.answered?.(this.watchHost(), answer) === true) return
    }
    await this.watchEvent(
      `${answer.agentKey}: ответ надзору пропущен (${answer.purpose})`)
  }

  // A watcher may resume the turn it interrupted with its own text, also after a pause
  // or a restart took the interrupt over; the line after the send tells its outcome.
  private async resumeTurn (record: AgentRecord): Promise<void> {
    let text: string | undefined
    for (const watcher of this.deps.watchers ?? []) {
      text = await watcher.resumeText?.(this.watchHost(), record.key)
      if (text !== undefined) break
    }
    await this.send(record, text ?? MESSAGES.resumed)
    if (text !== undefined) await this.watchOutcome(record)
  }

  // The line after a send of a text of a watcher; a deferred text tells it again when the
  // poll sends it.
  private async watchOutcome (record: AgentRecord): Promise<void> {
    if (this.closed) return
    const pending = record.pending
    if (pending?.deferred !== undefined) {
      pending.deferredWatch = true
      await this.save()
    }
    const outcome = pending?.runId !== undefined
      ? 'отправлен'
      : pending?.deferred !== undefined && pending.missingSince !== undefined
        ? 'отложен до файла сессии'
        : pending?.deferred !== undefined
          ? 'отложен до свободной сессии'
          : pending?.unknownLaunch === true
            ? 'отправлен с неизвестным исходом запуска'
            : 'не отправлен: запуск не удался'
    await this.ledger.event(`${record.key}: текст надзора ${outcome}`)
  }

  // A failed watcher leaves the pause it reacts to in place.
  // Strict for continue: a failed hook keeps the pause instead of lifting it with the
  // episodes of the pause still open.
  private async watchPaused (strict = false): Promise<void> {
    for (const watcher of this.deps.watchers ?? []) {
      try {
        await watcher.paused?.(this.watchHost())
      } catch (error) {
        await this.ledger.event(`надзор: пауза не обработана: ${message(error)}`)
        if (strict) {
          this.deps.notify(`mega-slam: пауза осталась – надзор: ${message(error)}; ` +
            '/mega-slam continue повторит')
          throw error
        }
      }
    }
  }

  // The status text of the agent's session for a stage; undefined before its launch.
  private async agentStatus (agentKey: string): Promise<string | undefined> {
    const record = this.state.agents[agentKey]
    if (record?.sessionKey === undefined) return undefined
    return await this.deps.rpc.status(record.sessionKey)
  }

  // A message of a stage into the turn the agent works on; false when no turn takes it,
  // and the stage sends the text with its next request instead.
  private async steerAgent (agentKey: string, text: string): Promise<boolean> {
    const record = this.state.agents[agentKey]
    const pending = record?.pending
    if (record?.sessionKey === undefined || pending?.runId === undefined ||
      pending.interrupted === true || pending.held !== undefined ||
      pending.asking === true || pending.stale === true ||
      this.state.paused !== undefined) {
      return false
    }
    try {
      await this.deps.rpc.steer(record.sessionKey, text)
      // The turn may have ended before the steer, which then reaches no one; the next
      // message repeats the text. The save that ends the stage operation stores it.
      record.notes.push(`Сообщение этапа: ${text} (повтор, отправлено во время хода)`)
      return true
    } catch (error) {
      await this.ledger.event(`${agentKey}: steer этапа не удался: ${message(error)}`)
      return false
    }
  }

  // ---- the human

  // mark changes the state with the prompt, before the save that stores both.
  private async addQuestions (
    title: string, questions: Question[], target: PromptTarget, mark?: () => void
  ): Promise<void> {
    this.state.counters.questions++
    const file = questionsPath(this.state.runDir, this.state.counters.questions)
    await writeQuestions(file, title, questions)
    mark?.()
    await this.addPrompt({ title, file, questions, target })
  }

  // Tells the coordinator of a saved question set, form or pause unless it has ended
  // meanwhile. Beside the queue: neither the form nor the pause waits for pi-subagents.
  private tell (id: string | undefined): void {
    this.detached(async () => {
      const open = peerItems(this.state)
        .find((item) => item.id === id && item.reply === undefined)
      if (open !== undefined) await this.deps.questions?.asked(this.channelHost(), open)
    })
  }

  // The calls of the channel to pi-subagents wait up to a timeout: they run beside the
  // queue, and only their changes of the state go through it.
  private detached (work: () => Promise<void>): void {
    this.inQueue.exit(() => {
      void work().catch(async (error: unknown) => {
        await this.guarded(async () => { throw error })
      })
    })
  }

  private async addPrompt (prompt: Omit<PendingPrompt, 'id'>): Promise<void> {
    this.state.counters.prompts++
    const added = { id: `p${pad2(this.state.counters.prompts)}`, ...prompt }
    this.state.prompts.push(added)
    this.untold.add(added.id)
    // Before the ledger: a disk that refuses the line must not hide the prompt.
    await this.save()
    await this.ledger.event(`вопрос человеку: ${prompt.title}` +
      (prompt.file === undefined ? '' : ` (${basename(prompt.file)})`))
    this.inQueue.exit(() => { this.show() })
  }

  // Nobody waits for these forms, so their failure is told here.
  private show (): void {
    void this.showPrompts().catch((error: unknown) => {
      this.deps.notify(`mega-slam: формы не показаны: ${message(error)}; ` +
        '/mega-slam answer покажет их')
    })
  }

  // Shows the open prompts one by one; a form the human puts off stays open until
  // /mega-slam answer or the next start of the regulation session.
  async showPrompts (): Promise<void> {
    if (this.showing) return
    this.showing = true
    const seen = new Set<string>()
    try {
      for (;;) {
        const prompt = this.state.prompts
          .find((item) => !seen.has(item.id) && item.reply === undefined)
        if (this.closed || prompt === undefined) break
        seen.add(prompt.id)
        if (!await this.showPrompt(prompt)) {
          this.deps.notify(`mega-slam: «${prompt.title}» ждёт ответа: /mega-slam answer`)
        }
      }
    } finally {
      this.showing = false
    }
  }

  // The form waits for the human outside the queue, so commands and completions go on
  // meanwhile; what the human gave goes through the queue.
  private async showPrompt (prompt: PendingPrompt): Promise<boolean> {
    // The work that added the prompt finishes first, so the form sees its stage data.
    await this.idle()
    if (this.closed) return true
    // The coordinator may have answered while the form waited for the queue; the copy
    // in the state keeps the type of prompt.reply unnarrowed for the code below.
    const current = this.state.prompts.find((item) => item.id === prompt.id)
    if (current === undefined || current.reply !== undefined) return true
    const ui = this.deps.ui()
    const dismissal = new AbortController()
    this.dismissals.set(prompt.id, dismissal)
    let reply: PromptReply | undefined
    try {
      reply = await this.formReply(prompt, ui, dismissal.signal)
    } catch (error) {
      if (this.closed) return true
      await this.ledger.event(`форма «${prompt.title}» не показана: ${message(error)}`)
      return false
    } finally {
      this.dismissals.delete(prompt.id)
    }
    // The coordinator answered while the form was open, and closed it; a form that gave
    // its answer all the same goes on and hears that the coordinator came first.
    if (dismissal.signal.aborted && reply === undefined) return true
    if (this.closed && reply === undefined) return true
    if (reply === undefined) {
      if ((ui === undefined || !ui.hasUI) && prompt.questions !== undefined) {
        this.deps.notify(questionsText(prompt.title, prompt.questions))
      }
      return false
    }
    const given = reply
    let taken = false
    await this.guarded(async () => { taken = await this.acceptReply(prompt.id, given) })
    if (this.closed) return true
    const earlier = prompt.reply
    if (!taken && earlier?.kind === 'answers' && earlier.by === 'coordinator') {
      this.deps.notify(`mega-slam: на «${prompt.title}» уже отвечено координатором`)
      await this.ledger.event(
        `ответ человека на «${prompt.title}» не принят: уже отвечено координатором`)
      return true
    }
    // A question dropped while its form was open waits for no answer.
    return taken || !this.state.prompts.includes(prompt)
  }

  private async formReply (
    prompt: PendingPrompt, ui: UiContext | undefined, signal: AbortSignal
  ): Promise<PromptReply | undefined> {
    if (prompt.questions !== undefined) {
      const answers = await askHuman(ui, prompt.questions, signal)
      return answers === undefined ? undefined : { kind: 'answers', answers }
    }
    const target = prompt.target
    if (target.kind !== 'stage') return undefined
    const stage = this.deps.stages[target.stage]
    const current = this.state.stage
    if (stage?.form === undefined || current?.id !== target.stage) return undefined
    const context: FormContext = {
      state: this.state,
      catalog: this.deps.catalog,
      ui: ui === undefined ? undefined : closedBy(ui, signal)
    }
    const value = await stage.form(context, current.data, target.tag)
    return value === undefined ? undefined : { kind: 'form', value }
  }

  private removePrompt (id: string): void {
    this.state.prompts = this.state.prompts.filter((item) => item.id !== id)
  }

  // Records what the human gave; answers go to decisions.md at once, and a paused run
  // delivers them after /mega-slam continue.
  private async acceptReply (id: string, reply: PromptReply): Promise<boolean> {
    const prompt = this.state.prompts.find((item) => item.id === id)
    if (prompt === undefined || prompt.reply !== undefined) return false
    prompt.reply = reply
    const coordinator = reply.kind === 'answers' && reply.by === 'coordinator'
    const peer = prompt.peer
    if (!coordinator && peer?.requestId !== undefined) {
      // Saved with the answer: a restart before the withdrawal still withdraws it.
      this.state.withdrawals = [...(this.state.withdrawals ?? []), peer.requestId]
      peer.requestId = undefined
    }
    try {
      await this.save()
    } finally {
      // The answer is taken even when a write fails: none must leave the form open.
      if (coordinator) {
        this.dismissals.get(id)?.abort()
        this.deps.notify(`mega-slam: на «${prompt.title}» ответил координатор`)
      }
    }
    try {
      await this.ledger.event(
        `${coordinator ? 'ответ координатора' : 'ответ человека'}: ${prompt.title}`)
      await this.record(prompt)
      if (this.state.paused !== undefined) {
        await this.ledger.event(`ответ «${prompt.title}» ждёт продолжения прогона`)
        return true
      }
      await this.deliverReply(prompt)
      return true
    } finally {
      // The withdrawal of the question waits for pi-subagents: the answer and the
      // effects it brings go first.
      if (!coordinator) {
        this.detached(async () => {
          await this.deps.questions?.answered(this.channelHost(), prompt)
        })
      }
    }
  }

  // The prompt leaves the state before the delivery, so the first save of the delivery
  // stores both together; a restart before it delivers the reply again.
  private async deliverReply (prompt: PendingPrompt): Promise<void> {
    if (prompt.reply === undefined) return
    await this.record(prompt)
    const prompts = this.state.prompts
    this.removePrompt(prompt.id)
    const accepted = this.accepted
    try {
      await this.deliver(prompt, prompt.reply)
    } catch (error) {
      if (this.accepted === accepted) this.state.prompts = prompts
      throw error
    }
    await this.save()
  }

  // Writes the answers of a reply to decisions.md once it is saved; a restart between
  // the two writes them again before the delivery.
  private async record (prompt: PendingPrompt): Promise<void> {
    const reply = prompt.reply
    if (reply === undefined || prompt.recorded === true) return
    if (reply.kind === 'answers' && prompt.file !== undefined) {
      const questions = prompt.questions ?? []
      await appendDecisions(join(this.state.runDir, 'decisions.md'),
        `${basename(prompt.file)}: ${prompt.title}`, questions, reply.answers, reply.by)
      this.state.answered.push({ file: prompt.file, questions })
    }
    prompt.recorded = true
    await this.save()
  }

  private async deliver (prompt: PendingPrompt, reply: PromptReply): Promise<void> {
    const target = prompt.target
    if (reply.kind === 'form') {
      if (target.kind !== 'stage') return
      const value = reply.value
      await this.dispatch(target.stage, async (stage, context, data) =>
        await stage.onForm?.(context, data, target.tag, value))
      return
    }
    const answers = reply.answers
    if (target.kind === 'agent') {
      const record = this.state.agents[target.agentKey] as AgentRecord | undefined
      if (record?.pending === undefined) return
      record.pending.asking = undefined
      const text = answersForAgent(prompt.questions ?? [], answers)
      await this.send(record, MESSAGES.answers(text))
    } else if (target.kind === 'supervisor') {
      await this.replySupervisor(target, answers)
    } else if (target.kind === 'stage') {
      await this.dispatch(target.stage, async (stage, context, data) =>
        await stage.onHuman?.(context, data, target.tag, answers))
    } else {
      await this.relaunchAnswer(target.agentKey, answers)
    }
  }

  private async replySupervisor (
    target: Extract<PromptTarget, { kind: 'supervisor' }>, answers: Answers
  ): Promise<void> {
    const answer = Object.hasOwn(answers, 'reply') ? answers.reply : undefined
    const text = answer?.custom ?? answer?.values.join(', ') ?? 'Человек не ответил.'
    const record = this.state.agents[target.agentKey] as AgentRecord | undefined
    const pending = record?.pending
    // A run the pause interrupted or that already ended cannot take the reply; it rides
    // along with the next message to the agent, such as the one of continue.
    let reason = 'запрос задал прерванный или законченный ход'
    if (pending?.runId === target.runId && pending.interrupted !== true &&
      pending.held === undefined && pending.pauseFor === undefined) {
      try {
        await this.deps.rpc.reply(target.runId, target.replyTo, text)
        this.answeredRequests.add(requestKey(target))
        return
      } catch (error) {
        reason = message(error)
      }
    }
    await this.ledger.event(`${target.agentKey}: ответ на запрос не доставлен: ` +
      `${reason}; уйдёт со следующим сообщением агенту`)
    if (record !== undefined) {
      record.notes.push(`Ответ человека на твой запрос: ${text}`)
      this.accepted++
    }
    await this.save()
  }

  // Also for a request that came while no controller ran.
  supervisorRequest (request: SupervisorRequest): void {
    this.requests.add(request)
    void this.guarded(async () => { await this.takeRequest(request) })
  }

  // The request stays until a save has its question: a close hands it over to the next
  // controller, and continue takes it again after a failure.
  private async takeRequest (request: SupervisorRequest): Promise<void> {
    if (!this.requests.has(request)) return
    const saves = this.saves
    const prompts = new Set(this.state.prompts)
    try {
      await this.onSupervisor(request)
      this.requests.delete(request)
    } catch (error) {
      // A question no save has would stay beside the one asked again.
      if (this.saves === saves) {
        this.state.prompts = this.state.prompts.filter((item) => prompts.has(item))
      } else {
        this.requests.delete(request)
      }
      throw error
    }
  }

  private async onSupervisor (request: SupervisorRequest): Promise<void> {
    const record = this.recordOf(request.runId)
    const key = record?.key ?? request.agent
    // A request of a turn that is stopped or dropped would ask for no stage; a turn the
    // run launched but no longer waits for has ended for it the same way.
    const ended = record === undefined && Object.values(this.state.agents)
      .some((agent) => agent.runIds.includes(request.runId))
    if (record?.intent !== undefined || ended) {
      await this.ledger.event(`${key}: обращение к супервизору снятого хода пропущено`)
      return
    }
    const question: Question = {
      id: 'reply',
      question: request.message !== '' ? request.message : 'Агент просит решения.',
      detail: `${key}: ${request.reason}`
    }
    // pi-subagents emits an unanswered request again after a reload, and a closed
    // controller may have left the same one. The answer of the coordinator may have
    // closed the question before its repeat came.
    if (this.answeredRequests.has(requestKey(request))) return
    if (this.state.prompts.some(({ target }) => target.kind === 'supervisor' &&
      target.runId === request.runId && target.replyTo === request.replyTo)) return
    const target: PromptTarget = {
      kind: 'supervisor', agentKey: key, runId: request.runId, replyTo: request.replyTo
    }
    await this.addQuestions(`Запрос агента ${key}`, [question], target)
  }

  // ---- pause, continue, notes and amendments

  async pause (reason: string, asked?: Asked): Promise<void> {
    await this.serial(this.carried(asked, async () => {
      await this.pauseRun(reason, true, asked, true)
    }))
  }

  private async act (request: ActionRequest): Promise<void> {
    await this.begun
    const { action, sessionId } = request
    const asked: Asked = { ...request, saved: false }
    try {
      if (action.kind === 'pause') {
        await this.pause(`пауза координатором ${sessionId}`, asked)
      } else if (action.kind === 'continue') {
        await this.resume(asked)
      } else if (action.kind === 'note') {
        await this.note(action.agent, action.text, asked)
      } else if (action.kind === 'amend') {
        const kind = action.question === undefined ? 'task' : 'answer'
        await this.amend(kind, action.text, action.question, asked)
      }
    } catch (error) {
      // The change is saved: what failed after it pauses the run as any failure.
      await this.guarded(async () => { throw error })
    }
  }

  // The work of a command in the queue: as it is for the human, once for an action. An
  // action that fails before its change is saved is refused.
  private carried (
    asked: Asked | undefined, work: () => Promise<void>
  ): () => Promise<void> {
    if (asked === undefined) return work
    const { requestId } = asked
    return async () => {
      if (this.state.actions?.some((item) => item.requestId === requestId) === true) {
        return
      }
      try {
        asked.admit(this.state)
        await work()
      } catch (error) {
        if (asked.saved) throw error
        await this.refuse(asked, error)
      }
    }
  }

  // A refusal leaves the run as it is, so a disk that refuses its writes pauses nothing.
  // Only the coordinator reads the outcomes: another session gets none.
  private async refuse (asked: Asked, error: unknown): Promise<void> {
    const text = message(error)
    const { action: { kind }, sessionId } = asked
    const failed = (problem: unknown): void => {
      this.deps.notify(`mega-slam: отказ действию ${kind} не записан: ` +
        message(problem))
    }
    await this.ledger.event(`действие ${kind} сессии ${sessionId} отклонено: ` +
      text.split('\n')[0]).catch(failed)
    if (this.state.coordinator?.sessionId !== sessionId) return
    await this.saveAsked(asked, text, undefined, true).catch(failed)
  }

  // Saves the state, with the outcome of the action when the change is of one. A failed
  // save undoes the change of an action: the save of its refusal must not carry it.
  private async saveAsked (
    asked: Asked | undefined, text: string, undo?: () => void, refused = false
  ): Promise<void> {
    if (asked === undefined) {
      await this.save()
      return
    }
    const former = this.state.actions
    const { requestId, action: { kind } } = asked
    this.state.actions = [...former ?? [],
      { requestId, kind, text, ...(refused ? { refused } : {}) }].slice(-ACTIONS_KEPT)
    try {
      await this.save()
    } catch (error) {
      this.state.actions = former
      undo?.()
      throw error
    }
    asked.saved = true
  }

  // The run does not change, so only the ledger tells a later coordinator the outcome.
  // Its line goes first: a crash before the save may repeat the line but not lose it.
  private async leaveAsIs (asked: Asked, text: string): Promise<void> {
    await this.ledger.event(
      `действие ${asked.action.kind} сессии ${asked.sessionId}: ${text}`)
    await this.saveAsked(asked, text)
  }

  private setPause (reason: string, told = false): void {
    const pause = pauseOf(reason, told)
    this.state.paused = pause
    if (pause.ask !== undefined) this.untold.add(pause.ask.id)
  }

  // Interrupts the working agents; their paused completions are no Stop of the human.
  // A pause found on a restart interrupts no one: what the agents finish meanwhile waits
  // for continue like any answer in a pause.
  private async pauseRun (
    reason: string, interrupt = true, asked?: Asked, told = false
  ): Promise<void> {
    if (this.state.paused !== undefined) {
      if (asked === undefined) return
      await this.leaveAsIs(asked, `прогон уже на паузе: ${this.state.paused.reason}`)
      return
    }
    this.setPause(reason, told)
    const errors: unknown[] = []
    // The save tells of the pause, before the ledger: a refused line must not hide it.
    // A refused save refuses an action whole; any other pause goes on without it.
    try {
      await this.saveAsked(asked, 'прогон поставлен на паузу', () => {
        this.state.paused = undefined
      })
    } catch (error) {
      if (asked !== undefined) throw error
      errors.push(error)
    }
    // A refused write of one step must not leave the other agents at work.
    const steps = [
      async () => { await this.announcePause(reason) },
      async () => { await this.watchPaused() },
      ...(interrupt ? Object.values(this.state.agents) : []).map((record) =>
        async () => { await this.interruptForPause(record) })
    ]
    for (const step of steps) {
      try {
        await step()
      } catch (error) {
        errors.push(error)
      }
    }
    if (errors.length > 0) throw errors[0]
  }

  private async interruptForPause (record: AgentRecord): Promise<void> {
    const pending = record.pending
    if (pending?.runId === undefined || pending.interrupted === true ||
      pending.held !== undefined || pending.asking === true || pending.stale === true ||
      record.intent !== undefined) {
      return
    }
    pending.pauseFor = pending.runId
    const errors: unknown[] = []
    const keep = (error: unknown): void => { errors.push(error) }
    // A refused save cancels no interrupt.
    await this.save().catch(keep)
    const sent = await this.interrupt(record).catch((error: unknown) => {
      keep(error)
      return false
    })
    // The agent goes on; its answer is held until continue like any other.
    if (!sent) {
      pending.pauseFor = undefined
      await this.save().catch(keep)
    }
    if (sent) this.watchSent.add(pending.runId)
    if (errors.length > 0) throw errors[0]
    if (sent) return
    await this.ledger.event(`${record.key}: ход не прерван, его итог дождётся continue`)
  }

  private async announcePause (reason: string): Promise<void> {
    await this.ledger.event(`пауза: ${reason}`)
    this.deps.notify(`mega-slam: пауза – ${reason}; /mega-slam continue продолжит`)
  }

  async resume (asked?: Asked): Promise<void> {
    await this.guarded(this.carried(asked, async () => { await this.continueRun(asked) }))
    // An action that moved nothing must not reopen a form the human put off.
    if (asked === undefined || asked.moved === true) this.show()
  }

  private async continueRun (asked?: Asked): Promise<void> {
    const paused = this.state.paused !== undefined
    if (!paused && this.state.phase !== 'waiting') {
      this.deps.notify('mega-slam: прогон не на паузе')
      if (asked !== undefined) {
        await this.leaveAsIs(asked, 'прогон не на паузе, ничего не изменилось')
      }
      return
    }
    // A crash between the save of the pause and its hook leaves the episodes open:
    // continue ends them at the start of the pause before lifting it, or fails.
    if (paused) await this.watchPaused(true)
    const former = this.state.paused
    const ask = former?.ask
    const withdrawals = this.state.withdrawals
    this.state.paused = undefined
    // Saved with the end of the pause: a restart before the withdrawal still withdraws.
    if (ask?.peer?.requestId !== undefined) {
      this.state.withdrawals = [...(withdrawals ?? []), ask.peer.requestId]
    }
    await this.saveAsked(asked, 'прогон продолжен', () => {
      this.state.paused = former
      this.state.withdrawals = withdrawals
    })
    if (ask !== undefined) {
      this.detached(async () => {
        await this.deps.questions?.answered(this.channelHost(), ask)
      })
    }
    if (asked !== undefined) asked.moved = paused
    await this.ledger.event('продолжение прогона' +
      (asked === undefined ? '' : ` координатором ${asked.sessionId}`))
    // A timer that fired in the pause is gone: the wait for a session file goes on.
    for (const record of Object.values(this.state.agents)) {
      const pending = record.pending
      if (pending?.deferred !== undefined && pending.missingSince !== undefined) {
        this.retryLater(record.key)
      }
    }
    await this.deliverInbox()
    await this.deliverStops()
    for (const request of [...this.requests]) await this.takeRequest(request)
    // Replies go first: an answer to a request of an interrupted run joins the message
    // that resumes it.
    for (const prompt of this.state.prompts.filter((item) => item.reply !== undefined)) {
      if (this.state.paused !== undefined) return
      await this.deliverReply(prompt)
    }
    // Held results go before any turn goes on, so a stop that one of them asks for
    // stops the agent first. A result that pauses the run again leaves the rest for
    // the next continue.
    for (const record of Object.values(this.state.agents)) {
      await this.drainOutbox()
      if (this.state.paused !== undefined) return
      const held = record.pending?.held
      if (record.pending === undefined || held === undefined) continue
      record.pending.held = undefined
      await this.afterTurn(record, async () => {
        await this.handleResult(record, held)
      }, held)
    }
    for (const record of Object.values(this.state.agents)) {
      await this.drainOutbox()
      if (this.state.paused !== undefined) return
      const pending = record.pending
      if (pending === undefined) continue
      if (pending.interrupted === true) {
        pending.interrupted = undefined
        await this.afterTurn(record, async () => { await this.takeUpTurn(record) })
      } else if (pending.stale === true) {
        await this.retry(record)
      } else if (pending.unsent === true) {
        await this.send(record,
          pending.message ?? await readFile(pending.assignmentPath, 'utf8'))
      } else if (this.watch.has(record.key) && pending.runId !== undefined &&
        pending.asking !== true) {
        this.watch.delete(record.key)
        await this.interruptDrop(record)
        await this.check(record)
      } else if (pending.runId !== undefined && pending.pauseFor === pending.runId) {
        // The completion of the interrupt of the pause resumes the turn; the timer asks
        // the session if none comes.
        this.watch.add(record.key)
      }
    }
    if (this.state.paused !== undefined) return
    await this.deliverAmends()
    // A contract write that failed again paused the run: no stage begins in a pause.
    if (this.state.paused !== undefined) return
    const next = this.state.next
    if (this.state.phase === 'waiting' && next !== undefined) {
      if (asked !== undefined && this.deps.stages[next.id] !== undefined) {
        asked.moved = true
      }
      await this.enterStage(next.id, next.input)
      // The architect of the stage just entered takes what waited for one.
      await this.deliverAmends()
    }
  }

  // A new try after /mega-slam continue. A launch of unknown outcome must not run twice:
  // a session of pi-web is asked for its status first; a spawn and a terminal resume,
  // whose new run only the lost reply named, go to the human, who sees the children in
  // pi-web or in the list of pi-subagents. again is the word of the human to launch.
  private async retry (record: AgentRecord, again = false): Promise<void> {
    const pending = record.pending
    if (pending === undefined) return
    const unknown = pending.unknownLaunch === true && !again
    if (unknown && (record.sessionKey === undefined || record.sessionByRun === true)) {
      const asked = this.state.prompts.some((item) =>
        item.target.kind === 'relaunch' && item.target.agentKey === record.key)
      if (!asked) await this.askRelaunch(record.key)
      return
    }
    const activity = unknown ? await this.activity(record) : undefined
    if (activity === 'running' || activity === 'unknown') {
      await this.ledger.event(`${record.key}: сессия агента не простаивает, ` +
        'повтор задания после её остановки')
      this.watch.add(record.key)
      return
    }
    if (record.intent === 'drop') {
      await this.endDrop(record, 'сессия снятого запроса простаивает, повтора нет')
      return
    }
    // Only a launch of unknown outcome repeats its message; a request given up on starts
    // over from the assignment.
    const repeat = pending.unknownLaunch === true ? pending.message : undefined
    // Read first: a failed read leaves the request to the next continue.
    const text = repeat ?? await readFile(pending.assignmentPath, 'utf8')
    pending.stale = undefined
    pending.unknownLaunch = undefined
    pending.corrections = 0
    pending.failures = 0
    await this.send(record, text)
  }

  private async askRelaunch (agentKey: string): Promise<void> {
    if (this.state.agents[agentKey]?.intent === 'drop') {
      await this.addQuestions(`Запуск агента ${agentKey}`, [{
        id: 'relaunch',
        question: `Запуск агента ${agentKey} мог начаться, но pi-subagents не ответил, ` +
          'а его запрос снят выходом этапа. Освободить агента для новых запросов?',
        detail: 'Живой первый запуск стоит остановить в pi-web или в терминале ' +
          'pi-subagents, иначе следующий запрос агенту пойдёт параллельно.',
        options: [{ value: 'free', label: 'Освободить' }]
      }], { kind: 'relaunch', agentKey })
      return
    }
    await this.addQuestions(`Запуск агента ${agentKey}`, [{
      id: 'relaunch',
      question: `Запуск агента ${agentKey} мог начаться, но pi-subagents не ответил. ` +
        'Запустить его заново?',
      detail: 'Если первый запуск жив, второй пойдёт параллельно: проверь подсессии ' +
        'сессии регламента в pi-web или список агентов pi-subagents в терминале.',
      options: [
        { value: 'again', label: 'Запустить заново' },
        { value: 'drop', label: 'Не запускать' }
      ]
    }], { kind: 'relaunch', agentKey })
  }

  private async relaunchAnswer (agentKey: string, answers: Answers): Promise<void> {
    const record = this.state.agents[agentKey] as AgentRecord | undefined
    const pending = record?.pending
    if (record === undefined || pending?.stale !== true) return
    const choice: string[] = Object.hasOwn(answers, 'relaunch')
      ? answers.relaunch.values
      : []
    if (record.intent === 'drop') {
      // Any other answer asks again: only the human frees the agent.
      if (choice.includes('free')) await this.endDrop(record, 'освобождён человеком')
      else await this.askRelaunch(record.key)
      return
    }
    if (choice.includes('again')) {
      await this.retry(record, true)
      return
    }
    // The launch stays of unknown outcome: a stage without onFailure pauses, and the
    // next continue asks the human again instead of launching.
    await this.giveUp(record, 'запуск отменён человеком', 'launch')
  }

  async note (agentKey: string, text: string, asked?: Asked): Promise<void> {
    await this.serial(this.carried(asked, async () => {
      if (this.state.committed) {
        throw new Error('прогон закоммичен: заметка – новая задача')
      }
      const record = this.state.agents[agentKey]
      if (record === undefined) throw new Error(`нет агента ${agentKey}`)
      if (asked === undefined) {
        await this.ledger.event(`заметка для ${agentKey}: ${text}`)
      }
      const pending = record.pending
      const working = pending?.runId !== undefined && pending.interrupted !== true &&
        pending.held === undefined && pending.asking !== true &&
        this.state.paused === undefined
      const target = working ? record.sessionKey : undefined
      if (asked !== undefined) {
        await this.leaveNote(asked, record, text, target)
        return
      }
      if (target !== undefined) {
        try {
          await this.deps.rpc.steer(target, `Заметка человека: ${text}`)
          // The turn may have ended before the steer, which then reaches no one; the
          // next message repeats the note.
          record.notes.push(`${text} (повтор заметки, отправленной во время хода)`)
          await this.save()
          return
        } catch (error) {
          await this.ledger.event(`${agentKey}: steer не удался (${message(error)}), ` +
            'заметка уйдёт со следующим запросом')
        }
      }
      record.notes.push(text)
      await this.save()
    }))
  }

  // The note of an action is saved before its steer, so neither a repeat after a crash
  // nor a failed save sends it twice. The next message repeats it: the steer may fail or
  // reach no one.
  private async leaveNote (
    asked: Asked, record: AgentRecord, text: string, target: string | undefined
  ): Promise<void> {
    const signed = `Заметка координатора: ${text}`
    record.notes.push(target === undefined
      ? signed
      : `${signed} (заметка могла прийти во время хода)`)
    await this.saveAsked(asked, target === undefined
      ? `заметка уйдёт ${record.key} со следующим запросом`
      : `заметка отправляется работающему ${record.key} и повторится со следующим ` +
        'запросом', () => { record.notes.pop() })
    await this.ledger.event(`заметка для ${record.key} от координатора ` +
      `${asked.sessionId}: ${text}`)
    if (target === undefined) return
    try {
      await this.deps.rpc.steer(target, signed)
    } catch (error) {
      await this.ledger.event(`${record.key}: steer не удался (${message(error)}), ` +
        'заметка уйдёт со следующим запросом')
    }
  }

  // Records an amendment of the contract: a new answer next to the old one in
  // decisions.md or a new edition of the task in task.md, both marked with the time.
  async amend (
    kind: 'answer' | 'task', text: string, question?: string, asked?: Asked
  ): Promise<void> {
    let saved = false
    const work = this.serial(this.carried(asked, async () => {
      if (this.state.committed) {
        throw new Error('прогон закоммичен: поправка – новая задача')
      }
      const at = new Date().toISOString()
      const by = asked === undefined ? '' : ` координатора ${asked.sessionId}`
      const source = asked === undefined ? '/mega-slam amend' : `тул${by}`
      let summary = `новая редакция задания${by} в task.md от ${at}: ${text}`
      let write: ContractWrite = {
        path: join(this.state.runDir, 'task.md'),
        text: `\n## Новая редакция задания ${at} (источник: ${source})\n\n` +
          `${text}\n`
      }
      if (kind === 'answer') {
        summary = `новый ответ${by} на вопрос «${question ?? ''}»: ${text}`
        write = {
          path: join(this.state.runDir, 'decisions.md'),
          text: `\n## Поправка ${at}\n\n- Вопрос: ${question ?? ''}\n` +
            (asked === undefined
              ? `- Новый ответ пользователя (заменяет прежний): ${text}\n`
              // A line of its own would leave the list item, a heading the section.
              : `- Новый ответ${by} (заменяет прежний): ` +
                `${text.replace(/\r?\n/g, '\n  ')}\n`)
        }
      }
      // The amendment and the write of its contract are saved together before the
      // contract changes: a restart or a failed write leaves both to be finished, and a
      // contract never changes alone.
      const writes = this.state.contractWrites ?? []
      this.state.amends.push(summary)
      writes.push(write)
      this.state.contractWrites = writes
      try {
        await this.saveAsked(asked, 'поправка принята, архитектор решит, что она меняет')
      } catch (error) {
        this.state.amends.pop()
        writes.pop()
        throw error
      }
      saved = true
      await this.ledger.event(`поправка: ${summary}`)
      await this.writeContract()
      if (this.state.paused === undefined) await this.deliverAmends()
    }))
    try {
      await work
    } catch (error) {
      if (!saved || asked !== undefined) throw error
      // The amendment is taken: the pause lets continue finish it, as act does for an
      // action.
      await this.guarded(async () => { throw error })
    }
  }

  // The architect answers an amendment by an action at the nearest safe point: a working
  // architect hears of it by steer and gets the assignment after its current one. The
  // amendment stays first in the queue until its answer, so a request dropped by the
  // exit of the stage leaves it to the architect of the next one.
  private async deliverAmends (): Promise<void> {
    // The architect hears only of an amendment its contract already has.
    if (!await this.writeContract()) return
    while (this.state.amends.length > 0 && this.state.paused === undefined) {
      const current = this.state.stage
      const stage = current === undefined ? undefined : this.deps.stages[current.id]
      // An architect whose action the stage cannot carry out would take the amendment
      // off the queue for nothing.
      const amend = current === undefined || stage?.onAmendAction === undefined
        ? undefined
        : stage.amendContext?.(this.context(), current.data)
      const text = this.state.amends[0]
      if (amend === undefined) {
        // Setup and a waiting run have no architect: the amendment waits for the next
        // stage that has one.
        if (!this.waitingAmends.has(text)) {
          this.waitingAmends.add(text)
          await this.ledger.event(`поправка ждёт архитектора этапа: ${text}`)
        }
        return
      }
      const spec: RequestSpec = {
        role: 'architect',
        model: amend.architect.model,
        ...(amend.architect.slot === undefined ? {} : { slot: amend.architect.slot }),
        template: { stage: 'setup', name: 'architect-amend' },
        data: {
          amend: text,
          state: amend.state,
          next_spec_path: amend.nextSpecPath,
          fix_spec_path: amend.fixSpecPath
        },
        purpose: AMEND_PURPOSE
      }
      const record = this.state.agents[this.keyOf(spec)]
      if (record?.pending?.purpose === AMEND_PURPOSE) return
      if (record?.pending !== undefined) {
        if (record.sessionKey !== undefined && record.pending.runId !== undefined &&
          record.pending.asking !== true && !this.steeredAmends.has(text)) {
          this.steeredAmends.add(text)
          const note = `Поправка контракта: ${text}. Действие по ней будет запрошено ` +
            'после текущего задания.'
          await this.deps.rpc.steer(record.sessionKey, note).catch(() => undefined)
        }
        return
      }
      await this.request(spec)
    }
  }

  // Finishes the saved writes of amendments in order. Each write replaces its file at
  // once, after the offset where it puts the text is saved: the file may grow during a
  // pause, so a write a crash left unrecorded is found by the offset of its own try and
  // not repeated. A failed write pauses the run, and continue or a restart tries again.
  private async writeContract (): Promise<boolean> {
    const writes = this.state.contractWrites ?? []
    while (writes.length > 0) {
      const write = writes[0]
      try {
        const current = await readContract(write.path, write.offset)
        const whole = Buffer.from(write.text, 'utf8')
        const offset = write.offset
        const done = offset !== undefined &&
          current.subarray(offset, offset + whole.length).equals(whole)
        if (!done) {
          if (offset !== current.length) {
            write.offset = current.length
            await this.save()
          }
          // Bytes, not text: a character the disk cut short keeps its bytes and offsets.
          await writeFileAtomic(write.path, Buffer.concat([current, whole]))
        }
      } catch (error) {
        const reason = `поправка не записана в ${basename(write.path)}: ` +
          `${message(error)}; continue допишет её`
        if (this.state.paused === undefined) {
          await this.pauseRun(reason)
        } else {
          await this.ledger.event(reason)
          this.deps.notify(`mega-slam: ${reason}`)
        }
        return false
      }
      writes.shift()
      await this.save()
    }
    return true
  }

  private async onAmendAnswer (stageId: string, value: unknown): Promise<void> {
    const action = value as { action: string, reason?: string }
    await this.ledger.event(`действие архитектора по поправке: ${action.action}` +
      (action.reason === undefined ? '' : ` – ${action.reason}`))
    if (action.action === 'none') {
      await this.amendSettled(stageId, 'none')
      return
    }
    if (action.action === 'stop') {
      // One save takes the handled answer and every stop, as for a stage handler.
      // Only an agent with a request has work to stop; an idle one keeps its session.
      const stops: StageEffect[] = Object.values(this.state.agents)
        .filter((record) => (record.role === 'executor' || record.role === 'fixer') &&
          record.retired !== true && record.pending !== undefined)
        .map((record) => ({ kind: 'retire', agentKey: record.key }))
      if (await this.amendSettled(stageId, 'stop', stops)) return
      const outbox = this.state.outbox ?? []
      outbox.push(...stops)
      this.state.outbox = outbox
      this.accepted++
      await this.save()
      return
    }
    await this.dispatch(stageId, async (stage, context, data) =>
      await stage.onAmendAction?.(context, data, value as AmendAction))
  }

  // Only the current stage that declares the hook hears of none and stop, after the
  // amendment left the queue. Its save takes the stops too: a crash before it repeats
  // the answer after the restart instead of losing the hold of the stage.
  private async amendSettled (
    stageId: string, action: 'none' | 'stop', stops: StageEffect[] = []
  ): Promise<boolean> {
    const stage = this.deps.stages[stageId]
    if (this.state.stage?.id !== stageId || stage?.onAmendSettled === undefined) {
      return false
    }
    await this.dispatch(stageId, async (current, context, data) => {
      this.effects?.push(...stops)
      return await current.onAmendSettled?.(context, data, action)
    })
    return true
  }

  // ---- restart

  // After a restart: a request whose launch is unknown stops the run for the human, a
  // running agent is awaited, an idle one repeats its last answer; then the open forms.
  async reconcile (): Promise<void> {
    const reconciled = this.guarded(async () => {
      if (this.state.phase === 'done') this.finishDue = true
      // A coordinator whose session is gone leaves the run before anything asks it.
      const channel = this.deps.questions
      if (channel !== undefined) {
        this.detached(async () => { await channel.reopened(this.channelHost()) })
      }
      // A refused write must not keep the walk from the agents: continue takes up only
      // what it has watched. The first failure goes out after the walk.
      const errors: unknown[] = []
      const attempt = async (step: () => Promise<void>): Promise<boolean> => {
        try {
          await step()
          return true
        } catch (error) {
          errors.push(error)
          return false
        }
      }
      const pause = async (reason: string): Promise<void> => {
        await attempt(async () => { await this.pauseRun(reason, false) })
      }
      // A crash between the binding of the session and the first save of setup leaves a
      // run that never entered a stage.
      if (this.state.phase === 'setup' && this.state.stage === undefined) {
        await attempt(async () => { await this.enterStage(STAGE_ORDER[0], {}) })
      }
      // An amendment saved before the restart may not have reached its contract.
      await attempt(async () => { await this.writeContract() })
      if (this.state.inbox !== undefined) {
        await pause(`ответ ${this.state.inbox.answer.agentKey} принят до ` +
          'перезапуска, этап его не обработал; continue передаст его этапу')
      }
      if (this.state.stops !== undefined) {
        await pause('остановка агента принята до перезапуска, этап её не обработал; ' +
          'continue передаст её этапу')
      }
      if (this.state.prompts.some((item) => item.reply !== undefined)) {
        await pause('ответ человека принят до перезапуска и не доставлен; ' +
          'continue доставит его')
      }
      const live: AgentRecord[] = []
      for (const record of Object.values(this.state.agents)) {
        const pending = record.pending
        if (pending === undefined || pending.asking === true) continue
        if (pending.held !== undefined || pending.interrupted === true ||
          pending.stale === true || pending.unsent === true) {
          // Only continue takes them up: a crash inside it left the run unpaused.
          await pause(`${record.key}: продолжение прервано перезапуском; ` +
            'continue завершит его')
          continue
        }
        if (pending.runId === undefined && pending.deferred === undefined) {
          pending.stale = true
          pending.unknownLaunch = true
          await attempt(async () => { await this.save() })
          await pause(`${record.key}: неизвестен исход запуска до перезапуска`)
          continue
        }
        if (pending.runId !== undefined) live.push(record)
        // A resume that waited for the session file before the restart goes on waiting.
        if (pending.deferred !== undefined && pending.missingSince !== undefined) {
          this.retryLater(record.key)
        }
      }
      // A paused run, or one a failure is about to pause, asks nothing of its agents
      // before continue.
      for (const record of live) {
        const checked = this.state.paused === undefined && errors.length === 0 &&
          await attempt(async () => {
            // The interrupt of a dropped request may not have gone out before the
            // restart.
            await this.interruptDrop(record)
            await this.check(record)
          })
        if (!checked) this.watch.add(record.key)
      }
      // An amendment saved before the restart may not have reached its architect.
      if (this.state.paused === undefined && errors.length === 0) {
        await attempt(async () => { await this.deliverAmends() })
      }
      if (errors.length > 0) throw errors[0]
    })
    this.markBegun()
    await reconciled
    this.show()
  }

  private async check (record: AgentRecord): Promise<void> {
    const pending = record.pending
    // An agent that asked the human waits for the answers, not for a repeat.
    if (pending === undefined || pending.asking === true ||
      record.sessionKey === undefined) return
    const activity = await this.activity(record)
    if (activity === 'interrupted' && record.intent === undefined) {
      await this.afterTurn(record, async () => {
        await this.foundInterrupted(record, pending)
      })
      return
    }
    if (activity === 'idle' || activity === 'interrupted') {
      // The turn of a stop or of a dropped request ended unseen.
      if (record.intent === 'retire') {
        await this.endStop(record, ', ход закончился, его завершение не пришло')
        return
      }
      if (record.intent === 'drop') {
        await this.endDrop(record,
          'ход снятого запроса закончился, его завершение не пришло')
        return
      }
      // Only this check knows of the end: until the message goes, it is made again.
      this.watch.add(record.key)
      await this.ledger.event(`${record.key}: итог хода потерян, запрошен повтор`)
      this.watch.delete(record.key)
      await this.send(record, MESSAGES.repeat)
      return
    }
    // The interrupt of a watcher or of a stop may not have gone out before the restart.
    const stop = record.intent === 'retire'
    if (activity === 'running' && pending.runId !== undefined &&
      (stop || pending.watchFor === pending.runId) &&
      !this.watchSent.has(pending.runId)) {
      if (await this.interrupt(record)) {
        this.watchSent.add(pending.runId)
      } else if (stop) {
        await this.endStop(record, ', итог его хода будет отброшен', undefined, false)
        return
      } else {
        pending.watchFor = undefined
        await this.save()
      }
    }
    this.watch.add(record.key)
  }

  private async foundInterrupted (
    record: AgentRecord, pending: PendingRequest
  ): Promise<void> {
    await this.ledger.event(`${record.key}: ход прерван до проверки`)
    if (pending.watchFor === pending.runId) {
      pending.pauseFor = undefined
      await this.watchInterrupted(record)
      return
    }
    // The interrupt of a pause that continue has lifted since: the turn goes on.
    const ours = pending.pauseFor === pending.runId
    pending.pauseFor = undefined
    if (ours) {
      await this.resumeTurn(record)
      return
    }
    pending.interrupted = true
    await this.save()
    await this.pauseRun(`${record.key}: ход прерван человеком (Stop)`)
  }

  private async activity (
    record: AgentRecord
  ): Promise<ReturnType<typeof statusActivity>> {
    try {
      return statusActivity(await this.deps.rpc.status(record.sessionKey ?? ''))
    } catch (error) {
      await this.ledger.event(`${record.key}: status не удался: ${message(error)}`)
      return 'unknown'
    }
  }

  private async poll (): Promise<void> {
    for (const record of Object.values(this.state.agents)) {
      // A send of this round may pause the run: nothing goes out after it.
      if (this.state.paused !== undefined) return
      const pending = record.pending
      if (pending === undefined) {
        this.watch.delete(record.key)
        continue
      }
      // A launch of unknown outcome goes out again only through retry: after status or
      // the word of the human.
      if (pending.deferred !== undefined && pending.stale !== true) {
        // A resume that waits for the session file goes by its own timer.
        if (!this.retries.has(record.key)) await this.sendDeferred(record.key)
      } else if (this.watch.has(record.key)) {
        this.watch.delete(record.key)
        if (pending.stale === true) await this.retry(record)
        else if (pending.runId !== undefined) await this.check(record)
      }
    }
  }
}
