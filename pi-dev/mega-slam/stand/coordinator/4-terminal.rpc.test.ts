// cspell:ignore регламента
// The stand scenario coordinator 4 in the terminal RPC mode.
import assert from 'node:assert/strict'
import { committed } from '../execution/helpers.ts'
import { cut, type Rpc, rpc } from '../lib/harness.ts'
import { COORDINATOR, toDone } from './helpers.ts'
// coordinator 4: the terminal has no coordinator.
async function terminal (s: Rpc): Promise<void> {
  s.play(toDone)
  await s.startRun()
  await committed(s)
  assert.equal(s.now().coordinator, undefined)
  const none = 'координатора нет: сессия регламента не в pi-web'
  assert.ok(s.ledger().includes(none), s.ledger())
  await s.send('/mega-slam coordinator')
  const notice = await s.until('the notice', () =>
    s.notices.find((text) => text.includes('нет координатора')))
  console.log('NOTICE:', cut(notice, 200))
}
rpc(
  import.meta.url, 'coordinator 4: the terminal has no coordinator', terminal, COORDINATOR
)
