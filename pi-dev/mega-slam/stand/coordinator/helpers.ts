// cspell:ignore subagents
// The shared parts of the scenarios of the coordinator, from the stand of
// 20261225-05-coordinator-attach: a coordinator stub opens the regulation session by
// peerOpen of pi-subagents, the done run sends it its outcome once. The run goes through
// the real setup, inspection and spec-review stages to the fixture of the end of
// execution, stand/fixtures/execution.ts. The scenario files hold the scenario bodies.
import assert from 'node:assert/strict'
import { ARCH_HEAD, REVIEW_HEAD, cut, type Options, type Web } from '../lib/harness.ts'
import type { Rule } from '../lib/provider.ts'
export const COORDINATOR: Options = {
  registry: 'coordinator',
  planInWork: true,
  extensions: ['rpc-driver.ts', 'peer-event-log.ts']
}
const reviewer = {
  role: 'reviewer',
  has: REVIEW_HEAD,
  dynamic: 'cycle-reviewer',
  kind: 'approve',
  first: 'worker'
} as const
export const toDone: Rule[] = [
  { id: 'arch-spec', role: 'architect', has: ARCH_HEAD, kind: 'spec' },
  { id: 'rev-go', phase: 'start', ...reviewer },
  { id: 'rev-done', phase: 'after', ...reviewer }
]
interface Opened { sessionId: string }
// The current session is the coordinator stub: peerOpen opens the regulation session,
// which takes the dialogs from then on.
export async function openPeer (s: Web): Promise<string> {
  const reply = await s.rpc(s.id, 'peerOpen', { message: `/mega-slam ${s.fx.plan}` })
  console.log('peerOpen reply:', cut(JSON.stringify(reply), 600))
  assert.equal(reply.success, true)
  const peer = (reply.data as Opened).sessionId
  assert.notEqual(peer, s.id)
  await s.listen(peer)
  s.id = peer
  return peer
}
