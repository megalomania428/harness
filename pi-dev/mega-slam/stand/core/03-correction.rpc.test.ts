// The stand scenario core 3 in the terminal RPC mode.
import assert from 'node:assert/strict'
import { assertSetUp, type Rpc, rpc, type Web } from '../lib/harness.ts'
import { CORE, architectSpec } from './helpers.ts'
// 3: an answer out of schema goes back to the same moderator.
export async function correction (s: Rpc | Web): Promise<void> {
  s.play([architectSpec], { badFirst: true })
  await s.startRun()
  await s.phase('waiting')
  assertSetUp(s)
  const calls = s.calls().filter((call) => call.role === 'moderator')
  assert.equal(calls.length, 2)
  assert.ok(calls[1].users >= 2, 'the correction reached the same session')
  assert.ok(s.ledger().includes('ответ не по схеме'))
}
rpc(
  import.meta.url,
  'core 3: an answer out of schema goes back to the moderator',
  correction,
  CORE
)
