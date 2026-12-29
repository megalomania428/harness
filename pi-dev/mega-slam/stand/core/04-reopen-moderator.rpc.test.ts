// The stand scenario core 4 in the terminal RPC mode.
import assert from 'node:assert/strict'
import { assertSetUp, type Rpc, rpc, type Web } from '../lib/harness.ts'
import { CORE, architectSpec, moderators } from './helpers.ts'
// 4: the session reopens in the middle of the turn of the moderator.
export async function reopenModerator (s: Rpc | Web): Promise<void> {
  s.play([architectSpec], { holdModerator: true })
  await s.send(`/mega-slam ${s.fx.plan}`)
  await s.held('mod')
  const key = s.agentKey('moderator')
  // The provider holds the turn before the core gets the answer to its launch.
  const sessionBefore = await s.settled('the saved session of the moderator', (state) =>
    state.agents[key]?.sessionKey)
  const opens = s.opens()
  await s.reload()
  await s.reopened(opens)
  s.release('mod')
  await s.confirmSetup()
  await s.phase('waiting')
  assertSetUp(s)
  assert.equal(s.now().agents[key].sessionKey, sessionBefore, 'the same session')
  assert.equal(moderators(s), 1, 'a single moderator turn: no second moderator')
  assert.equal(s.holds().length, 1)
}
rpc(
  import.meta.url,
  'core 4: the session reopens in the turn of the moderator',
  reopenModerator,
  CORE
)
