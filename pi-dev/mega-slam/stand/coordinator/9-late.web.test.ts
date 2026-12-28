// The stand scenario coordinator 9 in pi-web.
import assert from 'node:assert/strict'
import { cut, type Web, web } from '../lib/harness.ts'
import {
  COORDINATOR, askThenSpec, coordinatorAnswers, inspected, nextCoordinator, openPeer,
  peerEvents, reviewersHeld
} from './helpers.ts'
// coordinator 9: the coordinator changes while the former one answers: its late answer is
// turned away, the question goes to the new one and takes its answer.
async function late (s: Web): Promise<void> {
  s.play([...askThenSpec, ...coordinatorAnswers('coord')])
  const top = s.id
  const peer = await openPeer(s)
  await s.confirmSetup()
  await s.held('coord', 180_000)
  const next = await nextCoordinator(s)
  await s.command(peer, `/mega-slam coordinator ${next.id}`)
  await s.line('вопрос координатору отменён (', 60_000)
  // Both coordinators hold their turns now, so the former answers after the change.
  await s.until('the held new coordinator', () =>
    s.holds().filter((line) => line.hold === 'coord').length === 2, 60_000)
  s.release('coord')
  const answered = await s.until('the answers of both coordinators', () => {
    const calls = s.calls().filter((call) => call.rule === 'coord-answered')
    return calls.length === 2 ? calls : undefined
  }, 60_000)
  const refused = answered.filter((call) => call.results.includes('cancelled'))
  assert.equal(refused.length, 1, cut(JSON.stringify(answered), 3000))
  await inspected(s)
  const asks = peerEvents(s, 'subagent:peer-request')
    .filter((line) => line.data.interview?.type === 'mega-slam.questions')
  assert.deepEqual(asks.map((line) => line.sessionId), [top, next.id])
  const replies = peerEvents(s, 'subagent:peer-reply')
  assert.deepEqual(replies.map((line) => line.data.to), [next.id])
  assert.ok(s.file('decisions.md').includes('   - Ответ координатора: selected b'))
  await reviewersHeld(s)
}
web(import.meta.url, 'coordinator 9: the former coordinator answers late', late,
  COORDINATOR)
