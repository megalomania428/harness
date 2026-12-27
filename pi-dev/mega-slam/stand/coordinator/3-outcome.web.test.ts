// The stand scenario coordinator 3 in pi-web.
import assert from 'node:assert/strict'
import {
  SCOUT_HEAD, cut, observe, type Options, waitFor, type Web, web
} from '../lib/harness.ts'
import type { Rule } from '../lib/provider.ts'
import { COORDINATOR, openPeer, toDone } from './helpers.ts'
const FULL: Options = { ...COORDINATOR, env: { STAND_FULL: '1' } }
const DONE = { status: 'DONE', summary: 'найдено' }
const hold = (id: string, role: string, name: string): Rule =>
  ({ id, role, has: SCOUT_HEAD, hold: name, max: 1, json: DONE })
// A second message after the done run would come with the reopen: a window after it.
const NO_SECOND_MS = 5000
const messages = (s: Web): Array<Record<string, unknown>> =>
  s.peerLog().filter((line) => line.channel === 'subagent:peer-message')
// coordinator 3: the done run sends its outcome to the coordinator once.
async function outcome (s: Web): Promise<void> {
  s.play([
    hold('scout-hold', 'scout', 'scout'),
    hold('exec-hold', 'executor', 'exec'),
    hold('rev-hold', 'reviewer', 'rev'),
    ...toDone
  ])
  const top = s.id
  const peer = await openPeer(s)
  await s.confirmSetup()
  const working = (name: string): boolean =>
    s.holds().some((line) => line.hold === name)
  await s.until('the three agents work', () =>
    ['scout', 'exec', 'rev'].every(working), 300_000)
  assert.equal(messages(s).length, 0, 'nothing is sent while the run works')
  s.release('scout')
  await s.phase('done')
  const sent = await waitFor('the outcome message', () =>
    messages(s).length > 0 ? messages(s) : undefined, 60_000)
  const event = sent[0] as {
    sessionId: string
    data: {
      kind: string
      requestId: string
      message: string
      data: { type: string, runRel: string }
      sender: { sessionId: string }
    }
  }
  // The core saves reported after it sends the message and writes the ledger.
  const state = await waitFor('the reported outcome', () => {
    const now = s.now()
    return now.coordinator?.reported !== undefined ? now : undefined
  }, 30_000)
  assert.equal(event.sessionId, top, 'taken by the coordinator')
  assert.equal(event.data.kind, 'message')
  assert.equal(event.data.data.type, 'mega-slam.outcome')
  assert.equal(event.data.data.runRel, state.runRel)
  assert.equal(event.data.sender.sessionId, peer)
  assert.ok(event.data.message.startsWith(`mega-slam: прогон ${state.runRel} завершён`),
    cut(event.data.message, 200))
  assert.equal(state.coordinator?.reported, event.data.requestId)
  assert.ok(s.ledger().includes(
    `итог поставлен в очередь координатору ${top} (${event.data.requestId})`), s.ledger())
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
  assert.equal(messages(s).length, 1, 'no second message after the reopening')
  assert.equal(s.now().coordinator?.reported, event.data.requestId)
}
web(import.meta.url, 'coordinator 3: the done run sends its outcome once', outcome, FULL)
