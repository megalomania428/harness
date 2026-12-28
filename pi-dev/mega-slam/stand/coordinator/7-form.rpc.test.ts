// The stand scenario coordinator 7 in the terminal RPC mode.
import assert from 'node:assert/strict'
import { answerQuestions, cut, type Rpc, rpc } from '../lib/harness.ts'
import { COORDINATOR, askThenSpec, inspected, reviewersHeld } from './helpers.ts'
// coordinator 7: the terminal has no coordinator: the questions go to the form alone.
async function formOnly (s: Rpc): Promise<void> {
  s.play(askThenSpec)
  await s.startRun()
  await answerQuestions(s)
  await inspected(s)
  assert.equal(s.now().coordinator, undefined)
  const ledger = s.ledger()
  assert.ok(!ledger.includes('вопрос координатору'), cut(ledger, 3000))
  const decisions = s.file('decisions.md')
  console.log(`DECISIONS:\n${decisions}`)
  assert.ok(decisions.includes('   - Ответ пользователя: selected b'), 'the form answer')
  await reviewersHeld(s)
}
rpc(
  import.meta.url, 'coordinator 7: the terminal asks by the form alone', formOnly,
  COORDINATOR
)
