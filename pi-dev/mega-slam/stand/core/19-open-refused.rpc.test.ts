// The stand scenario core 19 in the terminal RPC mode.
import assert from 'node:assert/strict'
import { chmodSync } from 'node:fs'
import { join } from 'node:path'
import { ANSWERS, type Rpc, rpc } from '../lib/harness.ts'
import { CORE, FIRST_QUESTION, SPEC, architect, askFirst } from './helpers.ts'
// 19: the disk refuses the ledger line of the opening: the run is reconciled all the
// same, so its open question shows in the new process.
async function openRefused (s: Rpc): Promise<void> {
  s.play([
    askFirst,
    { id: 'arch-after-answers', role: 'architect', has: ANSWERS, json: SPEC }
  ])
  await s.startRun()
  const shown = async (): Promise<boolean> => (await s.dialogs())
    .some((dialog) => dialog.title.includes(FIRST_QUESTION.question))
  await s.until('the form', shown)
  const file = await s.sessionFile()
  const ledger = join(s.dir(), 'ledger.md')
  chmodSync(ledger, 0o444)
  await s.restart(file)
  await s.until('the form of the reopened run', shown)
  chmodSync(ledger, 0o644)
  assert.ok(s.notices.some((text) => text.includes('строка журнала не записана')))
  await s.pick(FIRST_QUESTION.question, 'Путь А')
  await s.phase('waiting')
  assert.equal(architect(s).length, 2)
}
rpc(
  import.meta.url,
  'core 19: a refused ledger line does not keep a reopened run unreconciled',
  openRefused,
  CORE
)
