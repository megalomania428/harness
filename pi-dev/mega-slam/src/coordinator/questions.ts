// cspell:ignore subagents
import { basename } from 'node:path'
import { questionsText } from '../core/form.ts'
import type { Answers, Question } from '../core/questions.ts'
import { RpcError, type PeerReply } from '../core/rpc.ts'
import { MAX_CORRECTIONS, type ChannelHost, type QuestionChannel } from '../core/run.ts'
import { isRecord } from '../core/schema.ts'
import type { PendingPrompt, RunState } from '../core/state.ts'
import {
  boundCoordinator, cancelWithdrawals, claimWithdrawals, withdrawPending
} from './index.ts'
// The interview type of a question set: the code of the coordinator tells it apart from
// the outcome.
export const QUESTIONS_TYPE = 'mega-slam.questions'
const REPLY_SHAPE =
  '{"answers": {"<id>": {"values": ["<value варианта>"], "custom": "<свой ответ>"}}}'
function message (error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
function isStrings (value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}
export type AnswersCheck =
  { ok: true, answers: Answers } | { ok: false, problems: string[] }
// The answers of the coordinator take what the form gives: known ids, the values of the
// options, one value or a custom text for a single choice, values and a custom text for
// a multiple one; an omitted id is a question left unanswered.
export function checkAnswers (
  questions: readonly Question[], value: unknown
): AnswersCheck {
  if (!isRecord(value) || !isRecord(value.answers)) {
    return { ok: false, problems: ['$.answers: must be object'] }
  }
  const problems: string[] = []
  const answers: Answers = {}
  for (const [id, raw] of Object.entries(value.answers)) {
    const at = `$.answers.${id}`
    const question = questions.find((item) => item.id === id)
    if (question === undefined) {
      problems.push(`${at}: no such question`)
      continue
    }
    const values: unknown = isRecord(raw) ? raw.values : undefined
    if (!isRecord(raw) || !isStrings(values)) {
      problems.push(`${at}.values: must be an array of strings`)
      continue
    }
    const extra = Object.keys(raw).filter((key) => key !== 'values' && key !== 'custom')
    if (extra.length > 0) problems.push(`${at}: ${extra.join(', ')} is not allowed`)
    const custom = raw.custom
    if (custom !== undefined && (typeof custom !== 'string' || custom.trim() === '')) {
      problems.push(`${at}.custom: must be a non-blank string`)
    }
    const options = (question.options ?? []).map((option) => option.value)
    const unknown = values.filter((item) => !options.includes(item))
    if (unknown.length > 0) {
      problems.push(`${at}.values: no options ${unknown.join(', ')}`)
    }
    if (new Set(values).size !== values.length) problems.push(`${at}.values: repeated`)
    if (question.multiple !== true && values.length > 1) {
      problems.push(`${at}.values: one value for a single choice`)
    }
    if (question.multiple !== true && values.length > 0 && custom !== undefined) {
      problems.push(`${at}: a single choice takes a value or custom, not both`)
    }
    if (values.length === 0 && custom === undefined) {
      problems.push(`${at}: neither values nor custom; omit an unanswered question`)
    }
    answers[id] = {
      values, ...(typeof custom === 'string' ? { custom: custom.trim() } : {})
    }
  }
  return problems.length > 0 ? { ok: false, problems } : { ok: true, answers }
}
function nameOf (prompt: PendingPrompt): string {
  return prompt.file === undefined
    ? `«${prompt.title}»`
    : `«${prompt.title}» (${basename(prompt.file)})`
}
function problemsText (problems: readonly string[]): string {
  return problems.length === 0
    ? ''
    : 'Прошлый ответ не прошёл проверку:\n' +
      `${problems.map((item) => `- ${item}`).join('\n')}\n\n`
}
function askText (
  state: Readonly<RunState>, prompt: PendingPrompt, problems: readonly string[]
): string {
  return `${problemsText(problems)}mega-slam: вопросы прогона ${state.runRel}\n` +
    `файл: ${prompt.file ?? ''}\n\n` +
    `${questionsText(prompt.title, prompt.questions ?? [])}\n\n` +
    `Ответь JSON по id вопросов: ${REPLY_SHAPE}. values – value выбранных вариантов, у ` +
    'вопроса без вариантов – пустой список; custom – свой ответ, необязателен; вопрос ' +
    'без ответа не указывай. Те же вопросы открыты формой в сессии регламента: ' +
    'принимается первый ответ.'
}
// For a set whose text beside its interview is over the limit of pi-subagents: the
// questions are in the interview and in the file.
function shortText (
  state: Readonly<RunState>, prompt: PendingPrompt, problems: readonly string[]
): string {
  const head = problemsText(problems)
  return `${head}mega-slam: вопросы прогона ${state.runRel}: «${prompt.title}»\n` +
    `файл: ${prompt.file ?? ''}\n\nОтветь JSON по id вопросов: ${REPLY_SHAPE}. ` +
    'values – value выбранных вариантов, у вопроса без вариантов – пустой список; ' +
    'custom – свой ответ, необязателен; вопрос без ответа не указывай. Те же вопросы ' +
    'открыты формой в сессии регламента: принимается первый ответ.'
}
function tooLarge (error: unknown): boolean {
  return error instanceof RpcError && error.code === 'invalid_params' &&
    /too large/i.test(error.message)
}
function isOpen (host: ChannelHost, prompt: PendingPrompt): boolean {
  return host.state.prompts
    .some((item) => item.id === prompt.id && item.reply === undefined)
}
// A request whose peerAsk has no applied result yet. requestId: what peerAsk returned;
// taken: the id of the reply handled as the answer to this request before that.
interface Send {
  prompt: PendingPrompt
  to: string
  requestId?: string
  taken?: string
  // The coordinator changed after the send: its request is only to withdraw.
  stale?: boolean
}
// The codes pi-subagents refuses a peerAsk with before it writes the request.
const UNSENT = new Set(['invalid_params', 'no_active_session', 'unsupported_method'])
// What peerAsk gave; undefined when nothing went out.
type Outcome = { requestId: string } | { error: unknown } | undefined

// A send whose outcome is not applied yet; open tells whether the controller that
// follows it still owns the run.
interface Flight {
  send: Send
  outcome: Promise<Outcome>
  open: () => boolean
}

// What tells the replies apart, by the sends and the request ids met. It lives in memory
// only: a restart takes a send without a saved request id as the border, peerAsk being
// not idempotent.
interface Sending {
  sends: Set<Send>
  flights: Set<Flight>
  lost: Map<string, Set<string>>
  known: Set<string>
  deferred: PeerReply[]
  held: PeerReply[]
  // The questions on their way to a send, by prompt id, with the problems to name.
  unsent: Map<string, readonly string[]>
}

// A reload makes a new instance of this module: the memory is kept in the process, by
// the run directory, for the controller that takes the run over.
function sendingOf (state: Readonly<RunState>): Sending {
  const key = Symbol.for('mega-slam.peer-sends')
  const holder = globalThis as { [key]?: Map<string, Sending> }
  holder[key] ??= new Map()
  const sending = holder[key].get(state.runDir) ?? {
    sends: new Set<Send>(),
    flights: new Set<Flight>(),
    lost: new Map<string, Set<string>>(),
    known: new Set<string>(),
    deferred: [],
    held: [],
    unsent: new Map<string, readonly string[]>()
  }
  holder[key].set(state.runDir, sending)
  return sending
}

// The ids being withdrawn leave the state once cancelled; a late reply to one of them
// must still not pass for the answer to a send on its way.
function claim (state: Readonly<RunState>): string[] {
  const { known } = sendingOf(state)
  for (const requestId of state.withdrawals ?? []) known.add(requestId)
  return claimWithdrawals(state)
}
export async function withdraw (host: ChannelHost): Promise<void> {
  await withdrawPending(host, () => claim(host.state))
}
// For the work of the queue that saved the list: it claims the ids at once, so a change
// queued behind it does not hold their cancels back.
export function withdrawSaved (host: ChannelHost): void {
  const mine = claim(host.state)
  host.detached(async () => { await cancelWithdrawals(host, mine) })
}
// The coordinator changes: a question on its way to the former one or still waiting for
// its send goes no further. Gives what undoes that when the change is not saved.
export function supersede (state: Readonly<RunState>): () => void {
  const sending = sendingOf(state)
  const unsent = [...sending.unsent]
  const sends = [...sending.sends].filter((send) => send.stale !== true)
  sending.unsent.clear()
  for (const send of sends) send.stale = true
  return () => {
    for (const [id, problems] of unsent) sending.unsent.set(id, problems)
    for (const send of sends) send.stale = false
  }
}
// Waits out a change of the coordinator on its way to the disk: a failed save puts back
// what a send outside the queue may have met changed.
async function changeSettled (host: ChannelHost): Promise<void> {
  await host.queued(async () => undefined)
}
// The send an early reply answers: the one peerAsk already gave its request id. Without
// that id – the only send to its sender without one, and none while a send to that sender
// has failed past a possible delivery: the ids of an answer are up to the coordinator, so
// they tell no sends apart.
function sendOf (state: Readonly<RunState>, reply: PeerReply): Send | undefined {
  const sending = sendingOf(state)
  const all = [...sending.sends]
  const own = all.find((send) => send.requestId === reply.requestId)
  if (own !== undefined) {
    return own.taken === undefined && own.stale !== true ? own : undefined
  }
  if (sending.lost.has(reply.to) || sending.known.has(reply.requestId) ||
    state.withdrawals?.includes(reply.requestId) === true) return undefined
  const sends = all.filter((send) => send.to === reply.to &&
    send.requestId === undefined && send.taken === undefined)
  return sends.length === 1 && sends[0].stale !== true ? sends[0] : undefined
}
// Gives the open question of that send, holding the request id of the reply as a saved
// result of peerAsk would; a closed one leaves the reply to wait for the result.
function takeEarly (
  host: ChannelHost, send: Send | undefined, reply: PeerReply
): PendingPrompt | undefined {
  const prompt = host.state.prompts.find((item) => item.id === send?.prompt.id)
  if (send === undefined || prompt === undefined || !isOpen(host, prompt)) {
    return undefined
  }
  const corrections = prompt.peer?.corrections ?? 0
  prompt.peer = { requestId: reply.requestId, to: send.to, corrections }
  return prompt
}
// The request goes outside the queue: the answer of the form meanwhile does not wait for
// it.
async function ask (
  host: ChannelHost, send: Send, problems: readonly string[]
): Promise<Outcome> {
  const { prompt, to } = send
  const { runRel, runDir } = host.state
  const interview = {
    type: QUESTIONS_TYPE,
    version: 1,
    runRel,
    runDir,
    file: prompt.file,
    title: prompt.title,
    questions: prompt.questions
  }
  try {
    try {
      const text = askText(host.state, prompt, problems)
      return { requestId: await host.rpc.peerAsk(to, text, interview) }
    } catch (error) {
      if (!tooLarge(error) || !host.open() || !isOpen(host, prompt)) throw error
      // The retry is a request of its own: the binding is checked again before it.
      let bound = await boundCoordinator(host)
      if (bound?.sessionId !== to || send.stale === true) {
        await changeSettled(host)
        bound = host.state.coordinator
      }
      if (bound?.sessionId !== to || send.stale === true) {
        await withdraw(host)
        return undefined
      }
      if (!host.open() || !isOpen(host, prompt)) throw error
      const text = shortText(host.state, prompt, problems)
      return { requestId: await host.rpc.peerAsk(to, text, interview) }
    }
  } catch (error) {
    return { error }
  }
}
// A failed send leaves the question to the form; the ledger tells why. True when the
// request is one to withdraw: its question closed meanwhile, saved with the others.
async function apply (
  host: ChannelHost, send: Send, outcome: Outcome
): Promise<boolean> {
  const { prompt, to } = send
  if (outcome === undefined) return false
  if ('error' in outcome) {
    await host.ledger.event(
      `вопрос координатору не отправлен: ${nameOf(prompt)}: ${message(outcome.error)}`)
    return false
  }
  const { requestId } = outcome
  const line = `вопрос координатору ${to}: ${nameOf(prompt)} (${requestId})`
  const current = host.state.prompts.find((item) => item.id === prompt.id)
  // The reply may have been taken while this work waited for the queue, and a
  // controller closed after its save may have stored the request.
  if (send.taken !== requestId && current?.peer?.requestId !== requestId) {
    if (current === undefined || current.reply !== undefined ||
      current.peer?.requestId !== undefined ||
      host.state.coordinator?.sessionId !== to || send.stale === true) {
      host.state.withdrawals = [...(host.state.withdrawals ?? []), requestId]
      await host.save()
      await host.ledger.event(`${line} закрыт до отправки; отменяется`)
      return true
    }
    current.peer = { requestId, to, corrections: current.peer?.corrections ?? 0 }
    await host.save()
  }
  await host.ledger.event(line)
  return false
}

// Applies the outcome of a flight in one work of the queue, so a close leaves it applied
// or whole to the next controller. A reply that came before the result and was not told
// apart is handled after it.
async function follow (host: ChannelHost, flight: Flight): Promise<void> {
  const outcome = await flight.outcome
  if (!host.open()) return
  const { send } = flight
  const sending = sendingOf(host.state)
  // Before the queue: a reply waiting in it must already meet what the send came to.
  if (outcome !== undefined && 'requestId' in outcome) {
    send.requestId = outcome.requestId
  } else if (outcome !== undefined &&
    !(outcome.error instanceof RpcError && UNSENT.has(outcome.error.code))) {
    const lost = sending.lost.get(send.to) ?? new Set<string>()
    sending.lost.set(send.to, lost.add(send.prompt.id))
  }
  let closed = false
  await host.queued(async () => {
    try {
      closed = await apply(host, send, outcome)
    } finally {
      sending.flights.delete(flight)
      sending.sends.delete(send)
      if (send.requestId !== undefined) sending.known.add(send.requestId)
      for (const reply of sending.deferred.splice(0)) host.replay(reply)
    }
  })
  if (closed) await withdraw(host)
}

async function send (
  host: ChannelHost, prompt: PendingPrompt, to: string, problems: readonly string[]
): Promise<void> {
  if (!host.open() || !isOpen(host, prompt)) return
  const sending = sendingOf(host.state)
  const current: Send = { prompt, to }
  sending.unsent.delete(prompt.id)
  sending.sends.add(current)
  const flight = {
    send: current, outcome: ask(host, current, problems), open: host.open
  }
  sending.flights.add(flight)
  await follow(host, flight)
}

function takeOver (host: ChannelHost): void {
  for (const flight of sendingOf(host.state).flights) {
    if (flight.open()) continue
    flight.open = host.open
    host.detached(async () => { await follow(host, flight) })
  }
  // A closed controller ends the work of its queue, which may ask what it cannot send.
  for (const [id, problems] of sendingOf(host.state).unsent) {
    const prompt = host.state.prompts.find((item) => item.id === id)
    if (prompt === undefined) continue
    host.detached(async () => { await sendBound(host, prompt, problems) })
  }
}

// Whether a question whose send to the sender of the reply failed is still open: the
// reply may be the answer to it.
function mayAnswerLost (state: Readonly<RunState>, reply: PeerReply): boolean {
  const sending = sendingOf(state)
  if (sending.known.has(reply.requestId) ||
    state.withdrawals?.includes(reply.requestId) === true) return false
  const lost = sending.lost.get(reply.to)
  return state.prompts.some((item) => item.reply === undefined && lost?.has(item.id))
}

function refused (reply: PeerReply): string {
  return `ответ координатора ${reply.requestId} не принят: вопрос уже закрыт`
}

// The replies held for a lost send end once no such question is open.
async function settleHeld (host: ChannelHost): Promise<void> {
  const sending = sendingOf(host.state)
  if (!host.open()) return
  for (const reply of sending.held.splice(0)) {
    if (mayAnswerLost(host.state, reply)) sending.held.push(reply)
    else await host.ledger.event(refused(reply))
  }
}

async function asked (host: ChannelHost, prompt: PendingPrompt): Promise<void> {
  if (prompt.questions === undefined) return
  await sendBound(host, prompt, [])
}
// The session file of the coordinator is checked right before the request, after the
// wait for the old cancels: a file gone meanwhile drops the binding and sends nothing.
async function sendBound (
  host: ChannelHost, prompt: PendingPrompt, problems: readonly string[]
): Promise<void> {
  const { unsent } = sendingOf(host.state)
  unsent.set(prompt.id, problems)
  await withdraw(host)
  let coordinator = await boundCoordinator(host)
  while (unsent.get(prompt.id) !== problems || coordinator !== host.state.coordinator) {
    await changeSettled(host)
    // A saved change of the coordinator took the question over.
    if (unsent.get(prompt.id) !== problems) return
    coordinator = await boundCoordinator(host)
  }
  if (coordinator === undefined) {
    unsent.delete(prompt.id)
    await withdraw(host)
    return
  }
  await send(host, prompt, coordinator.sessionId, problems)
}
// The form answered first: the core saved the question into state.withdrawals with the
// answer; an answer the coordinator already gave comes all the same and finds the
// question closed.
async function answered (host: ChannelHost): Promise<void> {
  await settleHeld(host)
  await withdraw(host)
}
// pi-subagents gives no verified sender with the reply: the request id ties it to the
// question, which went to the session the run is bound to. An id not saved yet is told
// by the send on its way.
async function replied (host: ChannelHost, reply: PeerReply): Promise<void> {
  const coordinator = host.state.coordinator
  let prompt = host.state.prompts
    .find((item) => item.peer?.requestId === reply.requestId)
  let early: Send | undefined
  if (prompt === undefined && reply.requestId !== coordinator?.reported &&
    reply.to === coordinator?.sessionId) {
    early = sendOf(host.state, reply)
    prompt = takeEarly(host, early, reply)
  }
  try {
    await handleReply(host, reply, prompt)
  } finally {
    if (prompt !== undefined && early !== undefined) {
      early.taken = reply.requestId
    }
  }
}
async function handleReply (
  host: ChannelHost, reply: PeerReply, prompt: PendingPrompt | undefined
): Promise<void> {
  const coordinator = host.state.coordinator
  const peer = prompt?.peer
  if (prompt === undefined || peer === undefined) {
    if (coordinator !== undefined && reply.requestId === coordinator.reported) {
      if (reply.to !== coordinator.sessionId) return
      coordinator.settled = true
      await host.save()
      await host.ledger.event(`ответ координатора на итог: ${reply.status}`)
    } else if (reply.to === coordinator?.sessionId) {
      const sending = sendingOf(host.state)
      if (sending.sends.size > 0) {
        sending.deferred.push(reply)
      } else if (mayAnswerLost(host.state, reply)) {
        sending.held.push(reply)
        await host.ledger.event(`ответ координатора ${reply.requestId} отложен: ` +
          'отправка вопроса ему упала, привязать ответ не к чему; вопрос ждёт формы')
      } else {
        await host.ledger.event(refused(reply))
      }
    } else {
      await host.ledger.event(`ответ координатора ${reply.requestId} не принят: ` +
        `${reply.to} – не привязанный координатор`)
    }
    return
  }
  peer.requestId = undefined
  sendingOf(host.state).known.add(reply.requestId)
  if (reply.to !== peer.to || reply.to !== coordinator?.sessionId) {
    await host.save()
    await host.ledger.event(
      `ответ на ${nameOf(prompt)} не принят: ${reply.to} – не привязанный координатор`)
    return
  }
  if (reply.status !== 'replied') {
    await host.save()
    const outcome = reply.status === 'expired' ? 'истёк' : `закрыт: ${reply.status}`
    await host.ledger.event(`вопрос координатору ${nameOf(prompt)} ${outcome}; ` +
      'ответ – формой')
    return
  }
  const check: AnswersCheck = reply.parseError !== undefined
    ? { ok: false, problems: [`the reply is no JSON: ${reply.parseError}`] }
    : checkAnswers(prompt.questions ?? [], reply.structured)
  if (check.ok) {
    if (!await host.accept(prompt.id, check.answers)) await host.save()
    return
  }
  peer.corrections++
  await host.save()
  const problems = check.problems.join('; ')
  if (peer.corrections > MAX_CORRECTIONS) {
    await host.ledger.event(`ответ координатора на ${nameOf(prompt)} снова не по ` +
      `форме: ${problems}; ответ – только формой`)
    return
  }
  await host.ledger.event(`ответ координатора на ${nameOf(prompt)} не по форме ` +
    `(${String(peer.corrections)} из ${String(MAX_CORRECTIONS)}): ${problems}`)
  // The coordinator may be gone since the first question: no request to a lost one. The
  // retry waits for pi-subagents outside the queue, so it holds no answer of the form.
  host.detached(async () => {
    await sendBound(host, prompt, check.problems)
  })
}
async function reopened (host: ChannelHost): Promise<void> {
  await boundCoordinator(host)
  await settleHeld(host)
  await withdraw(host)
}
// Every question set of the run goes to the coordinator the run is bound to, while its
// form stays open in the regulation session: the first answer wins.
export const coordinatorQuestions: QuestionChannel = {
  asked, answered, replied, reopened, takeOver
}
