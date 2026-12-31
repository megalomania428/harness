// The stand scenario core 17 in the terminal RPC mode.
import assert from 'node:assert/strict'
import { chmodSync } from 'node:fs'
import { join } from 'node:path'
import { ARCH_HEAD, type Rpc, rpc } from '../lib/harness.ts'
import { CORE, SPEC, architect } from './helpers.ts'
const CORRECTION = 'Ответ не по схеме задания:'
// 17: the disk refuses the ledger while an answer out of schema is handled: the run
// pauses, and continue handles that answer, once.
async function ledgerRefused (s: Rpc): Promise<void> {
  s.play([
    {
      id: 'arch-bad',
      role: 'architect',
      has: ARCH_HEAD,
      hold: 'bad',
      max: 1,
      json: { action: 'unknown' }
    },
    { id: 'arch-fixed', role: 'architect', has: CORRECTION, json: SPEC }
  ])
  await s.startRun()
  await s.held('bad')
  const ledger = join(s.dir(), 'ledger.md')
  chmodSync(ledger, 0o444)
  s.release('bad')
  await s.paused()
  chmodSync(ledger, 0o644)
  await s.send('/mega-slam continue')
  await s.phase('waiting')
  const calls = architect(s)
  assert.equal(calls.length, 2, 'the bad answer and its correction')
  assert.ok(calls[1].lastUser.includes(CORRECTION))
  assert.equal(s.ledger().split('стенд: архитектор ответил spec').length, 2)
}
rpc(
  import.meta.url,
  'core 17: continue handles the answer a refused ledger cut short',
  ledgerRefused,
  CORE
)
