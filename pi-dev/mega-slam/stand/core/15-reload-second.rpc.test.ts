// The stand scenario core 15 in the terminal RPC mode.
import assert from 'node:assert/strict'
import { observe, rpc, type Rpc } from '../lib/harness.ts'
import { CORE, architect, toSecondTurn } from './helpers.ts'
// A repeated turn would come right after the end of the held one: a window after it.
const NO_REPEAT_MS = 3000
// 15: the regulation session reloads in the held turn of a resume: the result is kept.
async function reloadSecond (s: Rpc): Promise<void> {
  await toSecondTurn(s)
  const before = architect(s).length
  const opens = s.opens()
  await s.reload()
  await s.reopened(opens)
  s.release('second')
  await s.phase('waiting')
  await observe(NO_REPEAT_MS)
  const calls = architect(s)
  assert.equal(calls.length, before + 1, 'one call of the second turn, no repeat')
  assert.equal(s.holds().filter((hold) => hold.hold === 'second').length, 1)
  const text = s.ledger() + (await s.allNotices()).join('\n')
  assert.ok(!text.includes('итог хода потерян'), 'the result of the turn is not lost')
  assert.ok(!calls.some((call) => call.lastUser.includes('Прогон продолжен')),
    'no resume after the end of the turn')
}
rpc(
  import.meta.url,
  'core 15: a reload in the second turn keeps its result',
  reloadSecond,
  CORE
)
