// The stand scenario idle 21 in the terminal RPC mode.
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { RESUMED, cut, rpc, type Session } from '../lib/harness.ts'
import { IDLE, MARK, countOf, idleHold, lastUser } from './helpers.ts'
// idle 21: an interrupt of the watcher is no pause: the agent goes on with the resume
// text.
export async function interruptNoPause (s: Session): Promise<void> {
  s.play(idleHold)
  await s.startRun()
  await s.held('arch')
  const key = s.agentKey('architect')
  writeFileSync(MARK, key)
  await s.line('ход прерван надзором', 60_000)
  const ledger = s.ledger()
  assert.ok(ledger.includes('надзор прерывает ход'))
  assert.ok(ledger.includes(`стенд: interrupt ${key}: true`))
  assert.equal(countOf(ledger, /пауза:/g), 0, 'no pause line')
  await s.phase('waiting')
  assert.equal(s.now().paused, undefined)
  // The resume the interrupt asked for may wait for the session file of the child first.
  assert.equal(countOf(s.ledger(), /пауза:/g), 0, 'no pause line after the resume')
  assert.ok(lastUser(s, 'architect').includes(RESUMED), cut(lastUser(s, 'architect')))
}
rpc(
  import.meta.url,
  'idle 21: an interrupt of the watcher is no pause',
  interruptNoPause,
  IDLE
)
