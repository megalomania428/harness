// The stand scenario idle 22 in the terminal RPC mode.
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { RESUMED, cut, type Rpc, rpc } from '../lib/harness.ts'
import { IDLE, MARK, countOf, idleHold, lastUser } from './helpers.ts'
// idle 22: the process dies right after the interrupt; the restart finds the interrupted
// turn.
async function interruptKilled (s: Rpc): Promise<void> {
  s.play(idleHold)
  const file = await s.sessionFile()
  await s.startRun()
  await s.held('arch')
  const key = s.agentKey('architect')
  writeFileSync(MARK, `${key} exit`)
  await s.exited()
  console.log('PI died, signal/code:', s.child.signalCode, s.child.exitCode)
  const killedRun = s.now().agents[key].pending?.runId ?? ''
  await s.restart(file)
  await s.send(`/stand-status ${killedRun}`)
  await s.until('the status of the run', () =>
    s.audit().some((line) => line.event === 'status'), 30_000)
  await s.line('ход прерван надзором')
  const ledger = s.ledger()
  assert.ok(ledger.includes('ход прерван до проверки'), 'found by the check')
  assert.equal(countOf(ledger, /пауза:/g), 0, 'no pause line')
  await s.phase('waiting')
  assert.equal(s.now().paused, undefined)
  assert.ok(lastUser(s, 'architect').includes(RESUMED), cut(lastUser(s, 'architect')))
}
rpc(
  import.meta.url,
  'idle 22: an interrupt before the death is found on restart',
  interruptKilled,
  IDLE
)
