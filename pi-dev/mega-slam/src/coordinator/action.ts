// cspell:ignore subagents
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { RpcError, type PeerMessage, type Subagents } from '../core/rpc.ts'
import type { ChannelHost } from '../core/run.ts'
import { isRecord } from '../core/schema.ts'
import {
  answeredQuestions, loadState, type ActionOutcome, type RunAction, type RunState
} from '../core/state.ts'
import { checkCoordinator } from './runs.ts'

// The type of the message the tool of the coordinator sends to the regulation session.
export const ACTION_TYPE = 'mega-slam.action'
const WAKE_TYPE = 'mega-slam.wake'
export const ACTION_KINDS = ['amend', 'note', 'pause', 'continue'] as const

const POLL_MS = 250
// An open session has answered by then unless its queue is busy.
const WAKE_AFTER_MS = 5_000
const WAIT_MS = 60_000
// Errors of a sending that may have queued the message; any other one is a refusal.
const UNCONFIRMED = ['timeout', 'bad_reply']
// A refusal is kept in state.json, so its list is shorter than that of the status.
const REFUSAL_LIST_BYTES = 4_000
// Tells how to name an answered question the list has no room for.
export const HIDDEN_QUESTIONS = '; они в файлах questions-<NN>.md каталога прогона, ' +
  'question – «<файл>: <текст вопроса>»'

// A lost action looks like a waiting one, whose repeat would be carried out twice.
const LATER = 'Повторять действие не нужно: исход этого запроса покажет status, а ' +
  'после смены координатора – журнал прогона. Если исхода нет, а сессия регламента ' +
  'открыта и свободна, действие потеряно; повторять его – только по слову человека.'

const USAGE: Record<RunAction['kind'], string> = {
  amend: 'amend берёт text и необязательный question, без agent',
  note: 'note берёт agent и text, без question',
  pause: 'pause не берёт agent, question и text',
  continue: 'continue не берёт agent, question и text'
}

function message (error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function flat (text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function filled (value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== ''
}

// The items as a list within the bytes, the latest ones first to stay.
export function listed (
  items: readonly string[], bytes: number, hidden = ''
): string {
  const lines: string[] = []
  let room = bytes
  for (const item of [...items].reverse()) {
    const line = `- ${flat(item)}`
    room -= Buffer.byteLength(line) + 1
    if (room < 0) break
    lines.unshift(line)
  }
  const rest = items.length - lines.length
  const omitted = `- не показано более ранних: ${String(rest)}${hidden}`
  return [...(rest > 0 ? [omitted] : []), ...lines].join('\n')
}

// The whole form of an action; undefined for anything else, a field of another action
// included: an amend with an agent is a mistaken note, not a new edition of the task.
export function actionOf (value: unknown): RunAction | undefined {
  if (!isRecord(value)) return undefined
  const { kind, agent, question, text } = value
  if (kind === 'pause' || kind === 'continue') {
    const bare = agent === undefined && question === undefined && text === undefined
    return bare ? { kind } : undefined
  }
  if (!filled(text)) return undefined
  if (kind === 'note') {
    return filled(agent) && question === undefined ? { kind, agent, text } : undefined
  }
  if (kind !== 'amend' || agent !== undefined) return undefined
  if (question === undefined) return { kind, text }
  return filled(question) ? { kind, question, text } : undefined
}

export interface ActionParams { agent?: string, question?: string, text?: string }

// The action of a tool call. Models fill unused parameters with empty strings, so a
// blank one counts as absent.
export function actionOfCall (kind: RunAction['kind'], params: ActionParams): RunAction {
  const given = Object.entries({
    agent: params.agent, question: params.question, text: params.text
  }).filter(([, value]) => filled(value)).map(([name, value]) => [name, value?.trim()])
  const action = actionOf({ kind, ...Object.fromEntries(given) })
  if (action === undefined) throw new Error(USAGE[kind])
  return action
}

// A reading of the run takes none of the parameters of the actions.
export function checkReadCall (action: string, params: ActionParams): void {
  if ([params.agent, params.question, params.text].some(filled)) {
    throw new Error(`${action} не берёт agent, question и text`)
  }
}

// Refuses a name the run does not have; the command offers only existing ones.
function checkTarget (state: Readonly<RunState>, action: RunAction): void {
  if (action.kind === 'note' && !Object.hasOwn(state.agents, action.agent)) {
    const keys = Object.keys(state.agents)
    if (keys.length === 0) throw new Error('агентов ещё нет')
    throw new Error(`такого агента в прогоне нет, есть:\n${
      listed(keys, REFUSAL_LIST_BYTES)}`)
  }
  if (action.kind === 'amend' && action.question !== undefined) {
    const question = flat(action.question)
    const questions = answeredQuestions(state)
    if (questions.length === 0) throw new Error('отвеченных вопросов ещё нет')
    if (questions.some((item) => flat(item) === question)) return
    throw new Error(`такого отвеченного вопроса в прогоне нет, есть:\n${
      listed(questions, REFUSAL_LIST_BYTES, HIDDEN_QUESTIONS)}`)
  }
}

// A message to the code of the regulation session: the action goes the way of the command
// of the same name. The sender and the target are checked in the queue, right before the
// change.
export async function actionRequested (
  host: ChannelHost, request: PeerMessage
): Promise<void> {
  const { data, sender: { sessionId } } = request
  if (data.type !== ACTION_TYPE || data.runDir !== host.state.runDir) return
  const { requestId } = data
  const action = data.version === 1 ? actionOf(data.action) : undefined
  if (action === undefined || !filled(requestId)) {
    await host.ledger.event(`действие сессии ${sessionId} не разобрано, сообщение ` +
      request.requestId)
    return
  }
  await host.act({
    requestId,
    sessionId,
    action,
    admit: (state) => {
      checkCoordinator(state, sessionId)
      checkTarget(state, action)
    }
  })
}

// A message never opens a closed session, a question does, and pi-subagents 0.69.0-p011
// starts the opening within peerAsk: cancelled at once, the question leaves no card, and
// the opened session takes the waiting message. Gives the failure, if any.
async function wake (
  rpc: Subagents, state: Readonly<RunState>
): Promise<string | undefined> {
  const { runRel, runDir } = state
  let requestId: string
  try {
    requestId = await rpc.peerAsk(state.sessionId,
      `Открыть сессию регламента прогона ${runRel}; отвечать не нужно`,
      { type: WAKE_TYPE, version: 1, runRel, runDir })
  } catch (error) {
    return `вопрос-будильник сессии регламента не отправлен: ${message(error)}`
  }
  try {
    await rpc.peerCancel(requestId)
  } catch (error) {
    return `вопрос-будильник ${requestId} не отозван: ${message(error)}`
  }
  return undefined
}

// The state read by the end of the wait. A hung reading cannot be stopped, so it is left
// behind; the race still takes its late failure.
async function readBy (
  runDir: string, end: number, signal: AbortSignal | undefined
): Promise<RunState> {
  const settled = new AbortController()
  const signals = [settled.signal, ...(signal === undefined ? [] : [signal])]
  const late = sleep(Math.max(0, end - Date.now()), undefined,
    { signal: AbortSignal.any(signals) })
    .then(() => { throw new Error('state.json не прочитан к сроку') })
  try {
    return await Promise.race([loadState(runDir), late])
  } finally {
    settled.abort()
  }
}

// failure: of the last reading, when the wait ends without the outcome.
interface Wait { outcome?: ActionOutcome, failure?: Error }

// Waits for the outcome the regulation session saves with the change.
async function outcomeOf (
  runDir: string, requestId: string, sessionId: string, end: number,
  signal: AbortSignal | undefined
): Promise<Wait> {
  for (;;) {
    let state: RunState | undefined
    let failure: Error | undefined
    try {
      state = await readBy(runDir, end, signal)
    } catch (error) {
      signal?.throwIfAborted()
      failure = error as Error
    }
    if (state !== undefined) {
      const outcome = state.actions?.find((item) => item.requestId === requestId)
      if (outcome !== undefined) return { outcome }
      checkCoordinator(state, sessionId)
    }
    const left = end - Date.now()
    // A reading started at the very end would fail for lack of time alone.
    if (left <= 2 * POLL_MS) {
      if (left > 0) await sleep(left, undefined, { signal })
      return { failure }
    }
    await sleep(POLL_MS, undefined, { signal })
  }
}

// Sends the action of the coordinator and waits for its outcome; a refusal is an error.
export async function sendAction (
  rpc: Subagents, state: Readonly<RunState>, sessionId: string, action: RunAction,
  signal?: AbortSignal
): Promise<string> {
  checkTarget(state, action)
  const end = Date.now() + WAIT_MS
  const { runRel, runDir } = state
  const requestId = randomUUID()
  try {
    await rpc.peerMessage(state.sessionId,
      `Действие ${action.kind} координатора прогона ${runRel}`,
      { type: ACTION_TYPE, version: 1, requestId, runRel, runDir, action })
  } catch (error) {
    if (!(error instanceof RpcError) || !UNCONFIRMED.includes(error.code)) throw error
    throw new Error(`pi-subagents не подтвердил отправку: действие ${action.kind} ` +
      `прогону ${runRel}, запрос ${requestId}, могло уйти. ${LATER}`, { cause: error })
  }
  const sent = `действие ${action.kind} отправлено прогону ${runRel}, запрос ${requestId}`
  let wait: Wait
  const notes: string[] = []
  try {
    const wakeAt = Math.min(end, Date.now() + WAKE_AFTER_MS)
    wait = await outcomeOf(runDir, requestId, sessionId, wakeAt, signal)
    if (wait.outcome === undefined) {
      // Beside the wait: a slow answer of pi-subagents must not make the wait longer.
      void wake(rpc, state).then((problem) => {
        if (problem !== undefined) notes.push(problem)
      })
      wait = await outcomeOf(runDir, requestId, sessionId, end, signal)
    }
    if (wait.failure !== undefined) throw wait.failure
  } catch (error) {
    throw new Error(`${sent}, исход не прочитан: ${message(error)}. ${LATER}`,
      { cause: error })
  }
  const { outcome } = wait
  if (outcome === undefined) {
    return [`${sent}; исхода за ${String(WAIT_MS / 1000)} с нет.`, ...notes,
      `Действие ждёт, пока сессия регламента освободится или откроется, до 7 дней. ${
        LATER}`].join('\n')
  }
  if (outcome.refused === true) {
    throw new Error([`прогон ${runRel} отклонил ${action.kind}: ${outcome.text}`,
      ...notes].join('\n'))
  }
  return [`mega-slam: ${runRel}\n${outcome.text}`, ...notes].join('\n')
}
