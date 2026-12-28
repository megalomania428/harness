// The stand scenario coordinator 5 in pi-web.
import assert from 'node:assert/strict'
import { cut, type Web, web } from '../lib/harness.ts'
import {
  COORDINATOR, askThenSpec, coordinatorAnswers, inspected, openPeer, peerEvents,
  reviewersHeld
} from './helpers.ts'
const FIRST = 'Какой путь выбрать?'
// coordinator 5: the questions wake the coordinator up, its answer is taken, the form of
// the regulation session closes and the run goes on.
async function answers (s: Web): Promise<void> {
  s.play([...askThenSpec, ...coordinatorAnswers()])
  const top = s.id
  const peer = await openPeer(s)
  await s.confirmSetup()
  await inspected(s)
  const asks = peerEvents(s, 'subagent:peer-request')
    .filter((line) => line.data.interview?.type === 'mega-slam.questions')
  assert.equal(asks.length, 1, 'one question set to the coordinator')
  assert.equal(asks[0].sessionId, top, 'taken by the coordinator')
  assert.equal(asks[0].data.sender?.sessionId, peer)
  const replies = peerEvents(s, 'subagent:peer-reply')
  assert.equal(replies.length, 1, 'one reply')
  assert.equal(replies[0].sessionId, peer, 'the reply went to the regulation session')
  assert.equal(replies[0].data.status, 'replied')
  const decisions = s.file('decisions.md')
  console.log(`DECISIONS:\n${decisions}`)
  assert.ok(decisions.split('\n').includes('   - Выбранный вариант: «Путь Б»'),
    'the choice')
  assert.ok(decisions.includes('   - Ответ координатора: selected b'), 'the answer')
  assert.ok(decisions.includes('учесть всё'), 'the free answer')
  const ledger = s.ledger()
  assert.ok(ledger.includes(`вопрос координатору ${top}: `), cut(ledger, 3000))
  assert.ok(ledger.includes('ответ координатора: '), cut(ledger, 3000))
  await s.until('the closed form', async () => (await s.dialogs())
    .every((dialog) => !dialog.title.includes(FIRST)), 30_000)
  const architect = s.calls().filter((call) => call.role === 'architect')
  assert.equal(architect.length, 2)
  assert.ok(architect[1].lastUser.includes('Пришли ответы пользователя на вопросы'))
  await reviewersHeld(s)
}
web(
  import.meta.url, 'coordinator 5: the coordinator answers the questions', answers,
  COORDINATOR
)
