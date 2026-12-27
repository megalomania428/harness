// cspell:ignore коммита закоммичен
// The stand scenario core 9 in the terminal RPC mode.
import assert from 'node:assert/strict'
import { ARCH_HEAD, cut, type Rpc, rpc, type Web } from '../lib/harness.ts'
import { CORE } from './helpers.ts'
// 9: an amendment after the commit of the run is refused with a reason.
export async function amendCommitted (s: Rpc | Web): Promise<void> {
  s.play([{
    id: 'arch-consult',
    role: 'architect',
    has: ARCH_HEAD,
    json: { action: 'consult', question_path: '/tmp/consult.md' }
  }])
  await s.startRun()
  await s.until('the run is committed', () => s.state()?.committed === true)
  const task = s.file('task.md')
  await s.send('/mega-slam amend')
  await s.answer((dialog) => dialog.title.startsWith('Поправка прогона'),
    'Новая редакция задания')
  await s.answer((dialog) => dialog.title.startsWith('Новая редакция задания'),
    'правка после коммита')
  const refusal = await s.until('the refusal', async () =>
    (await s.allNotices()).find((notice) => notice.includes('прогон закоммичен')), 30_000)
  assert.equal(s.file('task.md'), task, 'task.md is unchanged')
  assert.deepEqual(s.now().amends, [])
  console.log('REFUSAL:', cut(refusal))
}
rpc(
  import.meta.url,
  'core 9: an amendment after the commit is refused',
  amendCommitted,
  CORE
)
