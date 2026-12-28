// The stand scenario coordinator 6 in pi-web.
import assert from 'node:assert/strict'
import { answerQuestions, cut, type Web, web } from '../lib/harness.ts'
import {
  COORDINATOR, askThenSpec, coordinatorAnswers, inspected, openPeer, peerEvents,
  reviewersHeld
} from './helpers.ts'
// coordinator 6: the form answers first: the question to the coordinator goes back and
// its late answer is turned away.
async function race (s: Web): Promise<void> {
  s.play([...askThenSpec, ...coordinatorAnswers('coord')])
  await openPeer(s)
  await s.confirmSetup()
  await s.held('coord', 180_000)
  await answerQuestions(s)
  await s.line('вопрос координатору отменён (', 60_000)
  s.release('coord')
  const late = await s.until('the late answer of the coordinator', () =>
    s.calls().find((call) => call.rule === 'coord-answered'), 60_000)
  assert.ok(late.results.includes('cancelled'), cut(late.results))
  await inspected(s)
  const decisions = s.file('decisions.md')
  console.log(`DECISIONS:\n${decisions}`)
  assert.ok(decisions.includes('   - Ответ пользователя: selected b'), 'the form answer')
  assert.ok(!decisions.includes('Ответ координатора'), 'no answer of the coordinator')
  const ledger = s.ledger()
  assert.ok(!ledger.includes('ответ координатора:'), cut(ledger, 3000))
  assert.equal(peerEvents(s, 'subagent:peer-reply').length, 0, 'no reply came back')
  await reviewersHeld(s)
}
web(import.meta.url, 'coordinator 6: the form answers first', race, COORDINATOR)
