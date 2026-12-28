// The stand scenario coordinator 3 in pi-web.
import assert from 'node:assert/strict'
import {
  SCOUT_HEAD, cut, observe, type Options, waitFor, type Web, web
} from '../lib/harness.ts'
import type { Rule } from '../lib/provider.ts'
import {
  COORDINATOR, coordinatorAck, openPeer, peerEvents, type PeerEvent, toDone
} from './helpers.ts'
const FULL: Options = { ...COORDINATOR, env: { STAND_FULL: '1' } }
const DONE = { status: 'DONE', summary: 'найдено' }
const hold = (id: string, role: string, name: string): Rule =>
  ({ id, role, has: SCOUT_HEAD, hold: name, max: 1, json: DONE })
// A second outcome after the done run would come with the reopen: a window after it.
const NO_SECOND_MS = 5000
const outcomes = (s: Web): PeerEvent[] => peerEvents(s, 'subagent:peer-request')
  .filter((line) => line.data.interview?.type === 'mega-slam.outcome')
// coordinator 3: the done run asks the coordinator once with its outcome.
async function outcome (s: Web): Promise<void> {
  s.play([
    hold('scout-hold', 'scout', 'scout'),
    hold('exec-hold', 'executor', 'exec'),
    hold('rev-hold', 'reviewer', 'rev'),
    ...toDone,
    ...coordinatorAck
  ])
  const top = s.id
  const peer = await openPeer(s)
  await s.confirmSetup()
  const working = (name: string): boolean =>
    s.holds().some((line) => line.hold === name)
  await s.until('the three agents work', () =>
    ['scout', 'exec', 'rev'].every(working), 300_000)
  assert.equal(outcomes(s).length, 0, 'nothing is sent while the run works')
  s.release('scout')
  await s.phase('done')
  const sent = await waitFor('the outcome question', () =>
    outcomes(s).length > 0 ? outcomes(s) : undefined, 60_000)
  const event = sent[0]
  // The core saves reported after it sends the question and writes the ledger.
  const state = await waitFor('the reported outcome', () => {
    const now = s.now()
    return now.coordinator?.reported !== undefined ? now : undefined
  }, 30_000)
  assert.equal(event.sessionId, top, 'taken by the coordinator')
  assert.equal(event.data.interview?.runRel, state.runRel)
  assert.equal(event.data.sender?.sessionId, peer)
  assert.ok(event.data.message.startsWith(`mega-slam: прогон ${state.runRel} завершён`),
    cut(event.data.message, 200))
  assert.equal(state.coordinator?.reported, event.data.requestId)
  assert.ok(s.ledger().includes(
    `итог отправлен координатору ${top} (${event.data.requestId})`), s.ledger())
  // The question woke the coordinator stub up; its answer goes to the ledger only.
  await s.line('ответ координатора на итог: replied', 60_000)
  const text = event.data.message
  console.log(`OUTCOME TEXT:\n${text}`)
  for (const part of ['этап execution: выход', 'executor/stand/worker:off: остановлен',
    'reviewer/stand/worker:off: запрос отброшен при выходе этапа',
    'reviewer/stand/worker:off: итог хода снятого запроса отброшен']) {
    assert.ok(text.includes(part), `the text has «${part}»`)
  }
  // The close and the opening of the regulation session send nothing a second time.
  const opens = s.opens()
  await s.close(peer)
  await s.open(peer)
  await s.reopened(opens)
  await observe(NO_SECOND_MS)
  assert.equal(outcomes(s).length, 1, 'no second outcome after the reopening')
  assert.equal(s.now().coordinator?.reported, event.data.requestId)
}
web(import.meta.url, 'coordinator 3: the done run asks its outcome once', outcome, FULL)
