// cspell:ignore subagents
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type {
  ExtensionAPI, ExtensionCommandContext, ExtensionContext
} from '@earendil-works/pi-coding-agent'
import { ACTION_TYPE, actionRequested } from './coordinator/action.ts'
import { ATTACH_TYPE, attachCommand, attachRequested } from './coordinator/attach.ts'
import { coordinatorCommand } from './coordinator/change.ts'
import { readOpener, reportOutcome } from './coordinator/index.ts'
import { coordinatorQuestions } from './coordinator/questions.ts'
import { registerCoordinatorTool } from './coordinator/tool.ts'
import { registerAgents, type Registration } from './core/agents.ts'
import { registerAskTool } from './core/ask-tool.ts'
import { writeFileAtomic } from './core/fs.ts'
import { ledgerHeader } from './core/ledger.ts'
import { NULL_MODEL, NULL_PROVIDER, registerNullProvider } from './core/models.ts'
import { NAME_RE, namesFromPlan, type RunNames } from './core/names.ts'
import { subagentsClient, type PeerReply, type SupervisorRequest } from './core/rpc.ts'
import {
  RunController, leaveMessages, takeMessages, takeOwnership, takeRequests,
  type ControllerDeps
} from './core/run.ts'
import { isRecord } from './core/schema.ts'
import {
  answeredQuestions, loadState, newRunState, saveState, type RunState
} from './core/state.ts'
import { gitText } from './git.ts'
import { envDefault, isFile } from './paths.ts'
import { createRunDir, DEFAULT_SPECS_REPO } from './run-dir.ts'
import { STAGES } from './stages/registry.ts'
import { escalationWatch } from './watch/escalation.ts'
import { idleWatch } from './watch/index.ts'
// The custom entry that binds a regulation session to its run directory.
export const RUN_ENTRY = 'mega-slam.run'
const AMEND_ANSWER = 'Новый ответ на вопрос'
const AMEND_TASK = 'Новая редакция задания'
const SUBCOMMANDS = [
  'status', 'pause', 'continue', 'answer', 'note', 'amend', 'coordinator', 'attach'
]
export type Command = { kind: 'start', task: string } | { kind: 'sub', word: string }
// A session without a run takes the whole argument as a task, unless it is only the
// name of a subcommand: a task may well begin with "continue". attach is for such a
// session, so it takes one word more: the run.
export function parseCommand (text: string, bound: boolean): Command {
  if (text === '') return { kind: 'sub', word: 'status' }
  const words = text.split(/\s+/)
  const word = words[0]
  const whole = words.length === 1 || (word === 'attach' && words.length === 2)
  if (SUBCOMMANDS.includes(word) && (bound || whole)) return { kind: 'sub', word }
  return { kind: 'start', task: text }
}
function message (error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
type SessionModel = Parameters<ExtensionAPI['setModel']>[0]
// Pi writes the session file only once an assistant message is in it, and the model of
// the regulation session never answers: an empty aborted answer of the null model lets
// the binding outlive Pi, reaches no provider and keeps the null model on a reopening.
function bindingMark (model: SessionModel): object {
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  return {
    role: 'assistant',
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: { ...usage, totalTokens: 0, cost: { ...usage, total: 0 } },
    stopReason: 'aborted',
    errorMessage: 'mega-slam: сессия привязана к прогону',
    timestamp: Date.now()
  }
}
// The null model goes first: a session bound to a run never keeps a real model.
// ctx.sessionManager is typed read-only, but Pi hands over the manager of the session.
export async function bindSession (
  pi: Pick<ExtensionAPI, 'setModel' | 'appendEntry'>, sessionManager: unknown,
  model: SessionModel, runDir: string
): Promise<void> {
  const writer = sessionManager as { appendMessage?: (message: object) => unknown }
  if (typeof writer.appendMessage !== 'function') {
    throw new Error('сессия Pi не даёт записать привязку к прогону')
  }
  if (!await pi.setModel(model)) {
    throw new Error('модель mega-slam/none не включилась')
  }
  pi.appendEntry(RUN_ENTRY, { runDir })
  writer.appendMessage(bindingMark(model))
}
type Notice = 'info' | 'warning' | 'error'
// Pi has no UI in its print and json modes, and notify does nothing there: the text goes
// to stderr, which neither mode takes for its output.
export function tell (
  ctx: Pick<ExtensionContext, 'hasUI' | 'ui'> | undefined, text: string,
  type: Notice = 'info',
  write: (line: string) => void = (line) => { process.stderr.write(line) }
): void {
  if (ctx?.hasUI === true) ctx.ui.notify(text, type)
  else write(`${text}\n`)
}
// Pi opens a session on the model of --model or of its settings, not always on the one
// the session saved; the bound session goes back to the null model before it runs.
export async function restoreNullModel (
  pi: Pick<ExtensionAPI, 'setModel'>,
  ctx: Pick<ExtensionContext, 'model' | 'modelRegistry'>
): Promise<boolean> {
  if (ctx.model?.provider === NULL_PROVIDER) return true
  const nullModel = ctx.modelRegistry.find(NULL_PROVIDER, NULL_MODEL)
  return nullModel !== undefined && await pi.setModel(nullModel)
}
export function boundRunDir (
  ctx: Pick<ExtensionContext, 'sessionManager'>
): string | undefined {
  let runDir: string | undefined
  for (const entry of ctx.sessionManager.getEntries() as unknown[]) {
    if (isRecord(entry) && entry.type === 'custom' && entry.customType === RUN_ENTRY &&
      isRecord(entry.data) && typeof entry.data.runDir === 'string') {
      runDir = entry.data.runDir
    }
  }
  return runDir
}
// A fence longer than every run of backticks of the text keeps the copy intact.
function fenceFor (text: string): string {
  const runs = [...text.matchAll(/`+/g)].map((match) => match[0].length)
  return '`'.repeat(Math.max(4, ...runs.map((length) => length + 1)))
}
// task.md: the argument of the command verbatim and a copy of the plan it names, so a
// later edit of the plan does not change the contract of the run.
export async function taskText (argument: string, planPath?: string): Promise<string> {
  const head = `# Задание\n\n${argument}\n`
  if (planPath === undefined) return head
  const plan = await readFile(planPath, 'utf8')
  const sha = createHash('sha256').update(plan).digest('hex')
  const fence = fenceFor(plan)
  return `${head}\n## Копия плана на момент запуска\n\nФайл: \`${planPath}\`\n\n` +
    `SHA256: ${sha}\n\n${fence}markdown\n${plan.replace(/\n$/, '')}\n${fence}\n`
}
function describe (state: Readonly<RunState>): string {
  const lines = [`mega-slam: ${state.runRel}`,
    `фаза: ${state.phase}${state.stage === undefined ? '' : ` (${state.stage.id})`}`]
  if (state.paused !== undefined) lines.push(`пауза: ${state.paused.reason}`)
  for (const record of Object.values(state.agents)) {
    const pending = record.pending
    if (pending !== undefined) lines.push(`${record.key}: ${pending.purpose}`)
  }
  if (state.prompts.length > 0) lines.push(`ждут ответа: ${String(state.prompts.length)}`)
  return lines.join('\n')
}
async function askNames (ctx: ExtensionCommandContext): Promise<RunNames | undefined> {
  const slug = (await ctx.ui.input('Краткое имя прогона', 'латиница и дефисы'))?.trim()
  if (slug === undefined || !NAME_RE.test(slug)) return undefined
  const topic = (await ctx.ui.input('Тема прогона, можно пусто', 'mega-slam'))?.trim() ??
    ''
  if (topic !== '' && !NAME_RE.test(topic)) return undefined
  return topic === '' ? { slug } : { slug, topic }
}
// The extension of the regulation: /mega-slam leads a run through pi-subagents while the
// model of its session never takes a turn.
export default function megaSlam (pi: ExtensionAPI): void {
  // A terminal child of pi-subagents loads the profile extensions too and stays quiet.
  if (process.env.PI_SUBAGENT_CHILD === '1') return
  registerNullProvider(pi)
  const rpc = subagentsClient(pi.events)
  registerCoordinatorTool(pi, rpc, describe)
  let controller: RunController | undefined
  // A session that holds a run entry stays on the null model even when its run fails
  // to open.
  let bound = false
  let registrations: Registration[] = []
  let session: ExtensionContext | undefined
  // pi-subagents gives each reply once, also while no controller runs: before the run is
  // loaded and between a shutdown and the next start. It waits here for the controller.
  const early: PeerReply[] = []
  // The same for the requests of the agents to their supervisor.
  const requests: SupervisorRequest[] = []
  let offEarly: (() => void) | undefined
  const listenEarly = (): void => {
    if (offEarly !== undefined) return
    const offs = [
      rpc.onPeerReply((reply) => { early.push(reply) }),
      rpc.onSupervisor((request) => { requests.push(request) })
    ]
    offEarly = () => { for (const off of offs) off() }
  }
  const forget = (): void => {
    early.length = 0
    requests.length = 0
  }
  const stopEarly = (): void => {
    offEarly?.()
    offEarly = undefined
  }
  listenEarly()
  // A message names its run: while no controller takes it, it waits in the process for
  // the next controller of that run, whatever sessions this runtime opens meanwhile.
  rpc.onPeerMessage((item) => {
    const { type, runDir } = item.data
    const known = type === ATTACH_TYPE || type === ACTION_TYPE
    if (controller === undefined && known && typeof runDir === 'string') {
      leaveMessages(runDir, [item])
    }
  })
  // The run whose controller the last shutdown closed, and the count of shutdowns.
  let left: string | undefined
  let shutdowns = 0
  // pi-web gives its ask_user before session_start. The tool of the package may stay
  // registered for a later session of the process, so it never counts as pi-web.
  let web = false
  let ownAsk = false
  const deps: ControllerDeps = {
    rpc,
    stages: STAGES,
    ui: () => session,
    catalog: () => session?.modelRegistry,
    toolNames: () => pi.getAllTools().map((tool) => tool.name),
    notify: (text) => { tell(session, text) },
    watchers: [idleWatch(), escalationWatch()],
    finished: reportOutcome,
    questions: coordinatorQuestions,
    messages: async (host, item) => {
      await attachRequested(host, item)
      await actionRequested(host, item)
    }
  }
  // A line the disk refuses must not keep an open run from its start or reconciliation.
  const log = async (active: RunController | undefined, text: string): Promise<void> => {
    try {
      await active?.ledger.event(text)
    } catch (error) {
      tell(session, `mega-slam: строка журнала не записана: ${message(error)}`, 'warning')
    }
  }
  const attach = async (state: RunState, reason: string): Promise<RunController> => {
    registrations = registerAgents(pi.events)
    const created = new RunController(state, deps)
    created.start()
    // No await since start: every reply and message reaches exactly one of the two
    // listeners.
    stopEarly()
    controller = created
    for (const item of takeMessages(state.runDir)) created.peerMessage(item)
    await log(created, reason)
    return created
  }
  const startRun = async (
    argument: string, ctx: ExtensionCommandContext
  ): Promise<void> => {
    if (controller !== undefined || boundRunDir(ctx) !== undefined) {
      throw new Error('эта сессия уже ведёт прогон; новый прогон – в новой сессии')
    }
    const model = ctx.model
    if (model === undefined || model.provider === NULL_PROVIDER) {
      throw new Error('выберите модель сессии: ею работает модератор')
    }
    const nullModel = ctx.modelRegistry.find(NULL_PROVIDER, NULL_MODEL)
    if (nullModel === undefined || !ctx.modelRegistry.hasConfiguredAuth(nullModel)) {
      throw new Error('нет модели mega-slam/none: пакет должен загружаться при старте Pi')
    }
    const ping = await rpc.ping()
    const caps = isRecord(ping.capabilities) ? ping.capabilities : {}
    if (caps.callerOwnedRuns !== true || caps.supervisorReply !== true ||
      !isRecord(caps.statusActivity) || !isRecord(caps.statusTurns) ||
      !isRecord(caps.peerOpen) || !isRecord(caps.peerMessages) ||
      !isRecord(caps.peerAsks) || !isRecord(caps.peerLifecycle)) {
      throw new Error('нужен pi-subagents 0.69.0-p011: callerOwnedRuns, ' +
        'supervisorReply, statusActivity, statusTurns, peerOpen, peerMessages, ' +
        'peerAsks и peerLifecycle')
    }
    const opener = await readOpener(rpc, web)
    const mainDir = await gitText(['rev-parse', '--show-toplevel'], { cwd: ctx.cwd })
    const candidate = resolve(ctx.cwd, argument)
    const planPath = !argument.includes('\n') && /\.md$/i.test(argument) &&
      await isFile(candidate)
      ? candidate
      : undefined
    const names = (planPath === undefined ? undefined : namesFromPlan(planPath)) ??
      await askNames(ctx)
    if (names === undefined) throw new Error('прогон не начат: нет краткого имени')
    // Absolute, so the run opens from any directory and by either of its paths.
    const specsRepo = resolve(envDefault('SPECS_REPO', DEFAULT_SPECS_REPO))
    const runRel = await createRunDir({ mainDir, specsRepo, ...names })
    const runDir = join(specsRepo, runRel)
    await writeFileAtomic(join(runDir, 'task.md'), await taskText(argument, planPath))
    await writeFileAtomic(join(runDir, 'ledger.md'), ledgerHeader(argument))
    const state = newRunState({
      runRel,
      runDir,
      specsRepo,
      mainDir,
      sessionId: ctx.sessionManager.getSessionId(),
      task: { argument, ...(planPath === undefined ? {} : { planPath }) },
      ...names,
      sessionModel: `${model.provider}/${model.id}:${pi.getThinkingLevel()}`
    })
    if (opener.coordinator !== undefined) state.coordinator = opener.coordinator
    await saveState(state)
    await bindSession(pi, ctx.sessionManager, nullModel, runDir)
    const created = await attach(state, `начало прогона ${runRel}, модель модератора ` +
      state.sessionModel)
    await log(created, opener.event)
    tell(ctx, `mega-slam: прогон ${runRel} начат`)
    void created.begin({})
  }
  const note = async (
    active: RunController, ctx: ExtensionCommandContext
  ): Promise<void> => {
    const keys = Object.keys(active.snapshot.agents)
    if (keys.length === 0) throw new Error('агентов ещё нет')
    const key = await ctx.ui.select('Заметка агенту', keys)
    const text = key === undefined ? undefined : await ctx.ui.input('Заметка', 'текст')
    if (key === undefined || text === undefined || text.trim() === '') return
    await active.note(key, text.trim())
  }
  const amend = async (
    active: RunController, ctx: ExtensionCommandContext
  ): Promise<void> => {
    const kind = await ctx.ui.select('Поправка прогона', [AMEND_ANSWER, AMEND_TASK])
    if (kind === AMEND_ANSWER) {
      const questions = answeredQuestions(active.snapshot)
      if (questions.length === 0) throw new Error('отвеченных вопросов ещё нет')
      const question = await ctx.ui.select('Вопрос', questions)
      const text = question === undefined
        ? undefined
        : await ctx.ui.input('Новый ответ', '')
      if (question === undefined || text === undefined || text.trim() === '') return
      await active.amend('answer', text.trim(), question)
    } else if (kind === AMEND_TASK) {
      const text = await ctx.ui.input('Новая редакция задания или путь к файлу с ней', '')
      if (text === undefined || text.trim() === '') return
      const path = resolve(ctx.cwd, text.trim())
      const edition = await isFile(path) ? await readFile(path, 'utf8') : text.trim()
      await active.amend('task', edition)
    }
  }
  const command = async (text: string, ctx: ExtensionCommandContext): Promise<void> => {
    const bound = controller !== undefined || boundRunDir(ctx) !== undefined
    const parsed = parseCommand(text, bound)
    if (parsed.kind === 'start') {
      await startRun(parsed.task, ctx)
      return
    }
    if (parsed.word === 'attach') {
      if (bound) {
        throw new Error('эта сессия уже ведёт прогон; attach – в сессии без прогона')
      }
      tell(ctx, await attachCommand(rpc, text.slice(parsed.word.length).trim()))
      return
    }
    const active = controller
    if (active === undefined) throw new Error('в этой сессии нет прогона')
    const word = parsed.word
    if (word === 'status') tell(ctx, describe(active.snapshot))
    if (word === 'pause') await active.pause('пауза командой человека')
    if (word === 'continue') await active.resume()
    if (word === 'answer') await active.showPrompts()
    if (word === 'note') await note(active, ctx)
    if (word === 'amend') await amend(active, ctx)
    if (word === 'coordinator') {
      tell(ctx, await coordinatorCommand(active, text.slice(word.length).trim(),
        ctx.sessionManager.getSessionDir()))
    }
  }
  pi.registerCommand('mega-slam', {
    description: 'Run regulation: /mega-slam <task or plan path> | status | pause | ' +
      'continue | answer | note | amend | coordinator [<session id or file> | off] | ' +
      'attach <run>',
    handler: async (args, ctx) => {
      session ??= ctx
      try {
        await command(args.trim(), ctx)
      } catch (error) {
        tell(ctx, `mega-slam: ${message(error)}`, 'error')
      }
    }
  })
  pi.on('session_start', async (event, ctx) => {
    session = ctx
    const hasAsk = pi.getAllTools().some((tool) => tool.name === 'ask_user')
    web = hasAsk && !ownAsk
    if (ctx.hasUI && !hasAsk) {
      registerAskTool(pi)
      ownAsk = true
    }
    const runDir = boundRunDir(ctx)
    bound = runDir !== undefined
    // Replies kept after a shutdown belong to the run it closed.
    if (left !== undefined && left !== runDir) forget()
    left = undefined
    if (runDir === undefined) {
      stopEarly()
      forget()
      return
    }
    const turn = shutdowns
    try {
      const nulled = await restoreNullModel(pi, ctx)
      early.unshift(...await takeOwnership(runDir))
      const state = await loadState(runDir)
      // A shutdown during the wait leaves nobody to close a controller.
      if (turn !== shutdowns) return
      if (state.sessionId !== ctx.sessionManager.getSessionId()) {
        tell(ctx, `mega-slam: прогон ${state.runRel} ведёт другая сессия`, 'warning')
        return
      }
      const reopened = await attach(state, `сессия регламента открыта (${event.reason})`)
      if (!nulled) {
        await log(reopened, 'модель mega-slam/none не включилась при открытии, ' +
          'ходы модели сессии прерываются')
      }
      void reopened.reconcile()
      // Queued after the reconciliation, in the order they came.
      for (const reply of early.splice(0)) reopened.peerReply(reply)
      for (const request of [...takeRequests(runDir), ...requests.splice(0)]) {
        reopened.supervisorRequest(request)
      }
    } catch (error) {
      tell(ctx, `mega-slam: прогон ${runDir} не открыт: ${message(error)}`, 'error')
    }
  })
  pi.on('session_shutdown', () => {
    shutdowns++
    if (controller !== undefined) {
      left = controller.snapshot.runDir
      controller.close()
      listenEarly()
    }
    controller = undefined
    bound = false
    for (const registration of registrations.splice(0)) registration.dispose()
    session = undefined
  })
  // The model of the regulation session never answers: typed text is refused, and a turn
  // that starts anyway, such as a wake-up past the input hook, is aborted and logged.
  pi.on('input', (_event, ctx) => {
    if (controller === undefined && !bound) return { action: 'continue' }
    tell(ctx, 'mega-slam: сессия регламента принимает только команды /mega-slam',
      'warning')
    return { action: 'handled' }
  })
  // A model picked by hand would answer a stray turn with a real provider, so the
  // regulation session goes back to the null model.
  pi.on('model_select', async (event, ctx) => {
    const active = controller
    if (active === undefined && !bound) return
    if (event.model.provider === NULL_PROVIDER) return
    const nullModel = ctx.modelRegistry.find(NULL_PROVIDER, NULL_MODEL)
    if (nullModel === undefined || !await pi.setModel(nullModel)) return
    const text = `модель сессии ${event.model.provider}/${event.model.id} ` +
      `заменена на ${NULL_PROVIDER}/${NULL_MODEL}`
    await log(active, text)
    tell(ctx, 'mega-slam: сессия регламента работает только на mega-slam/none',
      'warning')
  })
  pi.on('agent_start', (_event, ctx) => {
    if (controller === undefined && !bound) return
    ctx.abort()
    void log(controller, 'ход модели сессии регламента отклонён')
  })
}
