// cspell:ignore регламента
// The stand scenario coordinator 2 in pi-web.
import assert from 'node:assert/strict'
import { committed } from '../execution/helpers.ts'
import { type Web, web } from '../lib/harness.ts'
import { COORDINATOR, toDone } from './helpers.ts'
// coordinator 2: a session made directly has no coordinator.
async function direct (s: Web): Promise<void> {
  s.play(toDone)
  await s.startRun()
  await committed(s)
  assert.equal(s.now().coordinator, undefined)
  const none = 'координатора нет: сессию регламента открыли не через peer.open'
  assert.ok(s.ledger().includes(none), s.ledger())
  await s.command(s.id, '/mega-slam coordinator')
  await s.seen(s.id, 'нет координатора')
  assert.equal(s.peerLog().length, 0, 'no message went anywhere')
}
web(
  import.meta.url,
  'coordinator 2: no coordinator for a session made directly',
  direct,
  COORDINATOR
)
