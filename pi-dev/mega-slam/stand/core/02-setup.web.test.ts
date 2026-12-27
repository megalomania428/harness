// The stand scenario core 2 in pi-web.
import assert from 'node:assert/strict'
import { assertSetUp, type Web, web } from '../lib/harness.ts'
import { CORE, architectSpec } from './helpers.ts'
// 2: pi-web: the same, the moderator is a subsession of the regulation session.
async function webSetup (s: Web): Promise<void> {
  s.play([architectSpec])
  await s.startRun()
  await s.phase('waiting')
  assertSetUp(s)
  const children = await s.children()
  console.log('CHILDREN:', JSON.stringify(children))
  assert.ok(children.length >= 1, 'the moderator is a subsession of the session')
  assert.equal(await s.model(), 'mega-slam', 'the session switched to the null model')
}
web(
  import.meta.url,
  'core 2: the moderator is a subsession of the regulation session',
  webSetup,
  CORE
)
