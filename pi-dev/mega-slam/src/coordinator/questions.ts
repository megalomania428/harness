// cspell:ignore subagents
import { basename } from 'node:path'
import { questionsText } from '../core/form.ts'
import type { Answers, Question } from '../core/questions.ts'
import { RpcError, type PeerReply } from '../core/rpc.ts'
import { MAX_CORRECTIONS, type ChannelHost, type QuestionChannel } from '../core/run.ts'
import { isRecord } from '../core/schema.ts'
import { peerItems, type PeerItem, type RunState } from '../core/state.ts'
import {
  boundCoordinator, cancelWithdrawals, claimWithdrawals, withdrawPending
} from './index.ts'
import { isSetupForm, stallInterview, stallText } from './stall.ts'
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
// The reason of a pause may take many lines, a ledger event is one.
function nameOf (prompt: PeerItem): string {
  const title = prompt.title.split('\n')[0]
  return `«${title}»` + (prompt.file === undefined ? '' : ` (${basename(prompt.file)})`)
}
function problemsText (problems: readonly string[]): string {
  return problems.length === 0
    ? ''
    : 'Прошлый ответ не прошёл проверку:\n' +
      `${problems.map((item) => `- ${item}`).join('\n')}\n\n`
}
function askText (
  state: Readonly<RunState>, prompt: PeerItem, problems: readonly string[]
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
  state: Readonly<RunState>, prompt: PeerItem, problems: readonly string[]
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
function isOpen (host: ChannelHost, prompt: PeerItem): boolean {
  return peerItems(host.state)
    .some((item) => item.id === prompt.id && item.reply === undefined)
}
// A request whose peerAsk has no applied result yet. requestId: what peerAsk returned;
// taken: the id of the reply handled as the answer to this request before that.
interface Send {
  prompt: PeerItem
  to: string
  requestId?: string
  taken?: string
  // The coordinator changed after the send: its request is only to withdraw.
  stale?: boolean
  // The problems remembered when the send left: its request id settles only those.
  noted?: readonly string[]
}
// The codes pi-subagents refuses a peerAsk with before it writes the request.
const UNSENT = new Set(['invalid_params', 'no_active_session', 'unsupported_method'])
// What peerAsk gave; undefined when nothing went out. oversize: no text of the set is
// within the limit.
type Outcome =
  { requestId: string } | { error: unknown, oversize?: boolean } | undefined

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
  // The problems of the last answer by prompt id, until a send of the question gets its
  // id: a failed repeat is sent again with them.
  problems: Map<string, readonly string[]>
  // What no save has stored yet, so a reload would lose it: the last peer of a question
  // by prompt id and the request ids to withdraw.
  peers: Map<string, Peer>
  revoke: Set<string>
}
type Peer = NonNullable<PeerItem['peer']>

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
    unsent: new Map<string, readonly string[]>(),
    problems: new Map<string, readonly string[]>(),
    peers: new Map<string, Peer>(),
    revoke: new Set<string>()
  }
  holder[key].set(state.runDir, sending)
  return sending
}

// The ids being withdrawn leave the state once cancelled; a late reply to one of them
// must still not pass for the answer to a send on its way.
function claim (state: Readonly<RunState>): string[] {
  const { known, peers, revoke } = sendingOf(state)
  for (const requestId of state.withdrawals ?? []) known.add(requestId)
  const mine = claimWithdrawals(state)
  for (const requestId of mine) {
    revoke.delete(requestId)
    for (const [id, peer] of peers) if (peer.requestId === requestId) peers.delete(id)
  }
  return mine
}
// Puts what a refused save left in memory only back into a state read from the disk. A
// question closed or bound elsewhere takes no peer back, only its open request is to
// withdraw.
function adopt (state: RunState): void {
  const { peers, revoke } = sendingOf(state)
  const ids = new Set([...state.withdrawals ?? [], ...revoke])
  for (const [id, peer] of peers) {
    const item = state.coordinator?.sessionId !== peer.to
      ? undefined
      : peerItems(state).find((item) => item.id === id && item.reply === undefined)
    if (item !== undefined) item.peer = { ...peer }
    else if (peer.requestId !== undefined) ids.add(peer.requestId)
  }
  if (ids.size > 0) state.withdrawals = [...ids]
}
// A save writes the whole state, so nothing is left to remember after it.
async function store (host: ChannelHost): Promise<void> {
  await host.save()
  const { peers, revoke } = sendingOf(host.state)
  peers.clear()
  revoke.clear()
}
function remember (state: Readonly<RunState>, id: string, peer: Peer): void {
  sendingOf(state).peers.set(id, { ...peer })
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
  // The change takes the requests of the former coordinator from the state itself.
  const peers = [...sending.peers]
  const problems = [...sending.problems]
  sending.problems.clear()
  sending.unsent.clear()
  sending.peers.clear()
  for (const send of sends) send.stale = true
  return () => {
    for (const [id, list] of unsent) sending.unsent.set(id, list)
    for (const [id, list] of problems) sending.problems.set(id, list)
    for (const send of sends) send.stale = false
    for (const [id, peer] of peers) sending.peers.set(id, peer)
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
): PeerItem | undefined {
  const prompt = peerItems(host.state).find((item) => item.id === send?.prompt.id)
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
  const stall = prompt.questions === undefined
  const interview = stall
    ? stallInterview(host.state, prompt)
    : {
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
      const text = stall
        ? stallText(host.state, prompt, host.ledger.path)
        : askText(host.state, prompt, problems)
      return { requestId: await host.rpc.peerAsk(to, text, interview) }
    } catch (error) {
      if (stall || !tooLarge(error) || !host.open() || !isOpen(host, prompt)) throw error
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
      try {
        return { requestId: await host.rpc.peerAsk(to, text, interview) }
      } catch (refusal) {
        return { error: refusal, oversize: tooLarge(refusal) }
      }
    }
  } catch (error) {
    return { error }
  }
}
// A failed send leaves the question to the form; the ledger tells why. A request whose
// question closed meanwhile is saved with the ones to withdraw.
async function apply (
  host: ChannelHost, send: Send, outcome: Outcome
): Promise<void> {
  const { prompt, to } = send
  if (outcome === undefined) return
  const current = peerItems(host.state).find((item) => item.id === prompt.id)
  const wanted = current !== undefined && current.reply === undefined &&
    current.peer?.requestId === undefined &&
    host.state.coordinator?.sessionId === to && send.stale !== true
  if ('error' in outcome) {
    // No reopening sends what cannot fit.
    if (outcome.oversize === true && wanted) {
      current.peer = { to, corrections: current.peer?.corrections ?? 0, over: true }
      remember(host.state, prompt.id, current.peer)
      await store(host)
    }
    await host.ledger.event(
      `вопрос координатору не отправлен: ${nameOf(prompt)}: ${message(outcome.error)}`)
    return
  }
  const { requestId } = outcome
  const line = `вопрос координатору ${to}: ${nameOf(prompt)} (${requestId})`
  // The reply may have been taken while this work waited for the queue, and a
  // controller closed after its save may have stored the request.
  if (send.taken !== requestId && current?.peer?.requestId !== requestId) {
    if (!wanted) {
      host.state.withdrawals = [...(host.state.withdrawals ?? []), requestId]
      sendingOf(host.state).revoke.add(requestId)
      await store(host)
      await host.ledger.event(`${line} закрыт до отправки; отменяется`)
      return
    }
    current.peer = { requestId, to, corrections: current.peer?.corrections ?? 0 }
    remember(host.state, prompt.id, current.peer)
    await store(host)
  }
  await host.ledger.event(line)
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
    // An early wrong answer to this very request has remembered newer ones.
    if (sending.problems.get(send.prompt.id) === send.noted) {
      sending.problems.delete(send.prompt.id)
    }
  } else if (outcome !== undefined &&
    !(outcome.error instanceof RpcError && UNSENT.has(outcome.error.code))) {
    const lost = sending.lost.get(send.to) ?? new Set<string>()
    sending.lost.set(send.to, lost.add(send.prompt.id))
  }
  let closed = false
  await host.queued(async () => {
    let refused = true
    try {
      await apply(host, send, outcome)
      refused = false
    } finally {
      // Read from the state: a refused ledger line must not keep the request open.
      closed = send.requestId !== undefined &&
        host.state.withdrawals?.includes(send.requestId) === true
      // The handling of a refusal interrupts the agents: the claim must not wait for it.
      if (closed && refused) {
        closed = false
        withdrawSaved(host)
      }
      sending.flights.delete(flight)
      sending.sends.delete(send)
      if (send.requestId !== undefined) sending.known.add(send.requestId)
      for (const reply of sending.deferred.splice(0)) host.replay(reply)
    }
  })
  if (closed) await withdraw(host)
}

async function send (
  host: ChannelHost, prompt: PeerItem, to: string, problems: readonly string[]
): Promise<void> {
  if (!host.open() || !isOpen(host, prompt)) return
  const sending = sendingOf(host.state)
  const current: Send = { prompt, to, noted: sending.problems.get(prompt.id) }
  sending.unsent.delete(prompt.id)
  sending.sends.add(current)
  const flight = {
    send: current, outcome: ask(host, current, problems), open: host.open
  }
  sending.flights.add(flight)
  await follow(host, flight)
}

function takeOver (host: ChannelHost): void {
  // Before any send or reply meets the state.
  adopt(host.state)
  for (const flight of sendingOf(host.state).flights) {
    if (flight.open()) continue
    flight.open = host.open
    host.detached(async () => { await follow(host, flight) })
  }
  // A closed controller ends the work of its queue, which may ask what it cannot send.
  for (const [id, problems] of sendingOf(host.state).unsent) {
    const prompt = peerItems(host.state).find((item) => item.id === id)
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
  return peerItems(state).some((item) => item.reply === undefined && lost?.has(item.id))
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

async function asked (host: ChannelHost, prompt: PeerItem): Promise<void> {
  // A save that stores a question already sent tells of it too.
  if (isSetupForm(prompt) || prompt.peer?.requestId !== undefined ||
    prompt.peer?.over === true) return
  // A copy: sendChecked tells by identity that another send took the question over.
  const problems = sendingOf(host.state).problems.get(prompt.id) ?? []
  await sendBound(host, prompt, [...problems])
}
// A failed cancel of the old questions does not hold the new one back: it is raised once
// that one is sent.
async function sendBound (
  host: ChannelHost, prompt: PeerItem, problems: readonly string[]
): Promise<void> {
  sendingOf(host.state).unsent.set(prompt.id, problems)
  const cancels = withdraw(host)
  await cancels.catch(() => undefined)
  await sendChecked(host, prompt, problems)
  await cancels
}
// The session file of the coordinator is checked right before the request, after the
// wait for the old cancels: a file gone meanwhile drops the binding and sends nothing.
async function sendChecked (
  host: ChannelHost, prompt: PeerItem, problems: readonly string[]
): Promise<void> {
  const { unsent } = sendingOf(host.state)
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
  const { problems } = sendingOf(host.state)
  const open = peerItems(host.state).filter((item) => item.reply === undefined)
  for (const id of problems.keys()) {
    if (!open.some((item) => item.id === id)) problems.delete(id)
  }
  await settleHeld(host)
  await withdraw(host)
}
// pi-subagents gives no verified sender with the reply: the request id ties it to the
// question, which went to the session the run is bound to. An id not saved yet is told
// by the send on its way.
async function replied (host: ChannelHost, reply: PeerReply): Promise<void> {
  const coordinator = host.state.coordinator
  let prompt = peerItems(host.state)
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
  host: ChannelHost, reply: PeerReply, prompt: PeerItem | undefined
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
  const { known, peers, problems: noted } = sendingOf(host.state)
  const stored = async (): Promise<void> => {
    remember(host.state, prompt.id, peer)
    await store(host)
  }
  peer.requestId = undefined
  known.add(reply.requestId)
  if (reply.to !== peer.to || reply.to !== coordinator?.sessionId) {
    peer.over = true
    await stored()
    await host.ledger.event(
      `ответ на ${nameOf(prompt)} не принят: ${reply.to} – не привязанный координатор`)
    return
  }
  if (prompt.questions === undefined) {
    peer.over = true
    await stored()
    await host.ledger.event(`ответ координатора на ${nameOf(prompt)}: ${reply.status}`)
    return
  }
  if (reply.status !== 'replied') {
    peer.over = true
    await stored()
    const outcome = reply.status === 'expired' ? 'истёк' : `закрыт: ${reply.status}`
    await host.ledger.event(`вопрос координатору ${nameOf(prompt)} ${outcome}; ` +
      'ответ – формой')
    return
  }
  const check: AnswersCheck = reply.parseError !== undefined
    ? { ok: false, problems: [`the reply is no JSON: ${reply.parseError}`] }
    : checkAnswers(prompt.questions ?? [], reply.structured)
  if (check.ok) {
    // A refused save of the answer leaves the set to the form.
    remember(host.state, prompt.id, { ...peer, over: true })
    if (!await host.accept(prompt.id, check.answers)) await store(host)
    peers.delete(prompt.id)
    return
  }
  peer.corrections++
  const over = peer.corrections > MAX_CORRECTIONS
  if (over) {
    peer.over = true
    noted.delete(prompt.id)
  } else noted.set(prompt.id, check.problems)
  const problems = check.problems.join('; ')
  try {
    await stored()
    await host.ledger.event(over
      ? `ответ координатора на ${nameOf(prompt)} снова не по форме: ${problems}; ` +
        'ответ – только формой'
      : `ответ координатора на ${nameOf(prompt)} не по форме ` +
        `(${String(peer.corrections)} из ${String(MAX_CORRECTIONS)}): ${problems}`)
  } finally {
    // The reply is spent even when the save is refused, so the repeat still goes out. The
    // coordinator may be gone since the first question: no request to a lost one. The
    // retry waits for pi-subagents outside the queue, so it holds no answer of the form.
    if (!over) {
      host.detached(async () => {
        await sendBound(host, prompt, check.problems)
      })
    }
  }
}
// Asks again what has no request: its send failed or was lost with the process. Only the
// memory of the process knows a send on its way, so a death between the send and its save
// asks twice.
async function askUnsent (host: ChannelHost): Promise<void> {
  if (host.state.coordinator === undefined) return
  await host.queued(async () => {
    const { sends, unsent } = sendingOf(host.state)
    const busy = new Set([...unsent.keys(), ...[...sends].map((item) => item.prompt.id)])
    for (const item of peerItems(host.state)) {
      if (item.reply !== undefined || item.peer?.requestId !== undefined ||
        item.peer?.over === true || busy.has(item.id)) continue
      host.detached(async () => { await asked(host, item) })
    }
  })
}
async function reopened (host: ChannelHost): Promise<void> {
  await boundCoordinator(host)
  await host.queued(async () => {
    const { peers, revoke } = sendingOf(host.state)
    if (peers.size > 0 || revoke.size > 0) await store(host)
  })
  await settleHeld(host)
  await withdraw(host)
  await askUnsent(host)
}
// Every question set of the run goes to the coordinator the run is bound to, while its
// form stays open in the regulation session: the first answer wins. A stage form and a
// pause go as a message to confirm, once each: only their end closes them.
export const coordinatorQuestions: QuestionChannel = {
  asked, answered, replied, reopened, takeOver
}
