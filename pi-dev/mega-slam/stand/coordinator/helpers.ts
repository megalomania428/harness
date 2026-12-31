// cspell:ignore subagents
// The shared parts of the scenarios of the coordinator, from the stands of
// 20261225-05-coordinator-attach and 20261227-02-coordinator-questions: a coordinator
// stub opens the regulation session by peerOpen of pi-subagents, the run asks it its
// questions and, once done, its outcome. The scenario files hold the scenario bodies.
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { finalRules } from '../execution/helpers.ts'
import { ARCH_HEAD, cut, type Options, type Session, type Web } from '../lib/harness.ts'
import type { Rule } from '../lib/provider.ts'
export const COORDINATOR: Options = {
  planInWork: true,
  extensions: ['rpc-driver.ts', 'peer-event-log.ts']
}
// The shortest way to the commit: every review approves.
export const toDone: Rule[] = finalRules('approve')
const ANSWERED = 'Пришли ответы пользователя на вопросы'
// The architect asks the two questions of the stand and gives the spec on the answers;
// the reviewers of stage 2 are held.
export const askThenSpec: Rule[] = [
  { id: 'arch-ask', role: 'architect', has: ARCH_HEAD, kind: 'ask' },
  { id: 'arch-spec', role: 'architect', has: ANSWERED, kind: 'spec' },
  { id: 'rev-hold', role: 'reviewer', hold: 'reviewers' }
]
const STAND_ANSWERS = {
  answers: { q1: { values: ['b'] }, q2: { values: [], custom: 'учесть всё' } }
}
// The coordinator stub answers a question set as answerQuestions does by the form:
// «Путь Б» and the free answer «учесть всё»; hold keeps its turn until released, sets is
// how many sets it answers.
export function coordinatorAnswers (hold?: string, sets = 1): Rule[] {
  return [
    {
      id: 'coord-answer',
      has: 'mega-slam.questions',
      max: sets,
      reply: STAND_ANSWERS,
      ...(hold === undefined ? {} : { hold })
    },
    {
      id: 'coord-answered', has: 'mega-slam.questions', phase: 'after', text: 'ответ дан'
    }
  ]
}
// The coordinator stub answers the outcome question.
export const coordinatorAck: Rule[] = [
  { id: 'coord-ack', has: 'mega-slam.outcome', max: 1, reply: { ack: true } },
  { id: 'coord-acked', has: 'mega-slam.outcome', phase: 'after', text: 'итог принят' }
]
export interface PeerEvent {
  sessionId: string
  channel: string
  data: {
    requestId: string
    message: string
    interview?: {
      type?: string
      runRel?: string
      wtDir?: string
      branch?: string
      commit?: string
    }
    sender?: { sessionId: string }
    status?: string
    // The session a reply came from.
    to?: string
  }
}
export function peerEvents (s: Session, channel: string): PeerEvent[] {
  return s.peerLog().filter((line) => line.channel === channel) as unknown as PeerEvent[]
}
// The questions of the run to a coordinator with the interview type.
export function askedOf (s: Session, type: string): PeerEvent[] {
  return peerEvents(s, 'subagent:peer-request')
    .filter((line) => line.data.interview?.type === type)
}
// The outcome of the real commit reached the coordinator once and was confirmed.
export async function takenOutcome (s: Session, top: string): Promise<PeerEvent> {
  const event = await s.until('the outcome question', () =>
    askedOf(s, 'mega-slam.outcome').at(0), 60_000)
  // The core saves reported after it sends the question and writes the ledger.
  const state = await s.settled('the reported outcome', (now) =>
    now.coordinator?.reported === undefined ? undefined : now, 30_000)
  const { requestId, message, interview } = event.data
  assert.equal(event.sessionId, top, 'taken by the coordinator')
  assert.equal(state.coordinator?.reported, requestId)
  const { wtDir, branch, commit } =
    state.results.execution as Record<'wtDir' | 'branch' | 'commit', string>
  assert.equal(interview?.runRel, state.runRel)
  assert.deepEqual([interview?.wtDir, interview?.branch, interview?.commit],
    [wtDir, branch, commit], 'the fields of the commit')
  assert.ok(message.startsWith(`mega-slam: прогон ${state.runRel} завершён\n` +
    `worktree: ${wtDir}\nветка: ${branch}\nкоммит: ${commit}\n`), cut(message, 400))
  assert.ok(s.ledger().includes(`итог отправлен координатору ${top} (${requestId})`))
  await s.line('ответ координатора на итог: replied', 60_000)
  assert.equal(askedOf(s, 'mega-slam.outcome').length, 1, 'one outcome')
  return event
}
// The exit of stage 1 once the answers came.
export async function inspected (s: Session): Promise<void> {
  await s.until('the exit of inspection', () =>
    s.state()?.results.inspection !== undefined, 180_000)
}
// The end of a scenario: the reviewers of stage 2 all held, no child starts while the
// stand goes down.
export async function reviewersHeld (s: Session): Promise<void> {
  await s.until('the held reviewers', () => {
    const setup = s.now().setup as { models: { reviewer: unknown[] } }
    const held = s.holds().filter((line) => line.hold === 'reviewers')
    return held.length >= setup.models.reviewer.length
  }, 180_000)
}
// Another session to bind. Pi writes no file before the first answer of a model, and a
// message to itself makes pi-subagents write it without a turn.
export async function nextCoordinator (s: Web): Promise<{ id: string, path: string }> {
  const next = await s.create()
  const reply = await s.rpc(next.id, 'peerMessage', { to: next.id, message: 'файл' })
  assert.equal(reply.success, true)
  assert.ok(existsSync(next.path), `the session file ${next.path}`)
  return next
}
// A fork of a session by /clone of pi-web, which hands the runtime of the session over to
// the fork: the session itself closes until something opens it.
export async function forkSession (
  s: Web, id: string
): Promise<{ id: string, path: string }> {
  const reply = await s.web('POST', `/api/sessions/${id}/commands/run`,
    { cwd: s.fx.work, text: '/clone' })
  const { session } = reply.body as { session?: { id: string, path: string } }
  assert.ok(session !== undefined, `the clone: ${JSON.stringify(reply.body)}`)
  assert.notEqual(session.id, id)
  await s.listen(session.id)
  return session
}
// The entry of a card of pi-subagents with the text in the file of a session.
export async function noteCard (s: Session, file: string, text: string): Promise<string> {
  return await s.until(`the card «${text}»`, () =>
    (existsSync(file) ? readFileSync(file, 'utf8') : '').split('\n')
      .find((line) => line.includes('pi-subagents.peer-note') && line.includes(text)),
  60_000)
}
interface ToolResult {
  isError: boolean
  text: string
}
// The results of the tool mega_slam in the file of a session, once there are that many.
export async function toolResults (
  s: Session, file: string, count: number
): Promise<ToolResult[]> {
  return await s.until(`${String(count)} results of mega_slam`, () => {
    // The last piece is empty or a line still being written.
    const lines = (existsSync(file) ? readFileSync(file, 'utf8') : '').split('\n')
      .slice(0, -1).filter((line) => line.includes('"toolName":"mega_slam"'))
    if (lines.length < count) return undefined
    return lines.map((line) => {
      const { message } = JSON.parse(line) as {
        message: { isError: boolean, content: Array<{ text?: string }> }
      }
      const text = message.content.map((part) => part.text ?? '').join('\n')
      return { isError: message.isError, text }
    })
  }, 60_000)
}
interface Opened { sessionId: string }
// The current session is the coordinator stub: peerOpen opens the regulation session,
// which takes the dialogs from then on.
export async function openPeer (s: Web): Promise<string> {
  const reply = await s.rpc(s.id, 'peerOpen', { message: `/mega-slam ${s.fx.plan}` })
  console.log('peerOpen reply:', cut(JSON.stringify(reply), 600))
  assert.equal(reply.success, true)
  const peer = (reply.data as Opened).sessionId
  assert.notEqual(peer, s.id)
  await s.listen(peer)
  s.id = peer
  return peer
}
