// The stand scenario architect 3 in the terminal RPC mode.
import assert from 'node:assert/strict'
import { ARCH_HEAD, type Rpc, rpc } from '../lib/harness.ts'
import { architect, assertExit, holdReviewers } from './helpers.ts'
// architect 3: consult has no handler, the form, the return without the action, the
// spec.
async function consultMissing (s: Rpc): Promise<void> {
  s.play([
    { id: 'arch-consult', role: 'architect', has: ARCH_HEAD, kind: 'consult' },
    {
      id: 'arch-spec',
      role: 'architect',
      has: 'не подключено в этой версии',
      kind: 'spec'
    },
    holdReviewers
  ])
  await s.startRun()
  const missing = 'Действие consult архитектора не подключено'
  const form = await s.answer((dialog) => dialog.title.includes(missing),
    'Вернуть архитектору без этого действия')
  console.log('FORM:', JSON.stringify(form))
  await assertExit(s)
  const calls = architect(s)
  assert.equal(calls.length, 2)
  assert.ok(calls[1].lastUser.includes('Действие consult не подключено'), 'the event')
  assert.ok(calls[1].users >= 2, 'the same session')
  assert.ok(s.ledger().includes('действие consult архитектора не подключено'))
}
rpc(
  import.meta.url,
  'architect 3: consult without a handler, the return, the spec',
  consultMissing
)
