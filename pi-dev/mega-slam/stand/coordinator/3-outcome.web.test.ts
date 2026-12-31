// The stand scenario coordinator 3 in pi-web.
import assert from 'node:assert/strict'
import { committed, MESSAGE } from '../execution/helpers.ts'
import { COMMIT_HEAD, observe, type Web, web } from '../lib/harness.ts'
import {
  askedOf, COORDINATOR, coordinatorAck, openPeer, takenOutcome, toDone
} from './helpers.ts'
// A second outcome after the done run would come with the reopen: a window after it.
const NO_SECOND_MS = 5000
// coordinator 3: the done run asks the coordinator once with its outcome.
async function outcome (s: Web): Promise<void> {
  s.play([
    {
      id: 'commit-hold',
      role: 'moderator',
      has: COMMIT_HEAD,
      hold: 'commit',
      max: 1,
      json: { message: MESSAGE }
    },
    ...toDone,
    ...coordinatorAck
  ])
  const top = s.id
  const peer = await openPeer(s)
  await s.confirmSetup()
  await s.held('commit', 420_000)
  assert.equal(askedOf(s, 'mega-slam.outcome').length, 0, 'nothing before the commit')
  s.release('commit')
  await committed(s)
  const event = await takenOutcome(s, top)
  assert.equal(event.data.sender?.sessionId, peer)
  const text = event.data.message
  console.log(`OUTCOME TEXT:\n${text}`)
  for (const part of ['этап execution: вход', 'этап execution: выход']) {
    assert.ok(text.includes(part), `the text has «${part}»`)
  }
  // The close and the opening of the regulation session send nothing a second time.
  const opens = s.opens()
  await s.close(peer)
  await s.open(peer)
  await s.reopened(opens)
  await observe(NO_SECOND_MS)
  assert.equal(askedOf(s, 'mega-slam.outcome').length, 1,
    'no second outcome after the reopening')
  assert.equal(s.now().coordinator?.reported, event.data.requestId)
}
web(import.meta.url, 'coordinator 3: the done run asks its outcome once', outcome,
  COORDINATOR)
