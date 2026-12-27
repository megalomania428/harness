// The stand scenario core 12 in the terminal RPC mode.
import assert from 'node:assert/strict'
import { existsSync, statSync } from 'node:fs'
import { assertSetUp, type Rpc, rpc } from '../lib/harness.ts'
import { CORE, architectSpec } from './helpers.ts'
// 12: the terminal Pi ends in the middle of the moderator turn and a new Pi opens the
// session file on the model of the stub: the session is bound again, on the null model.
async function restartRpc (s: Rpc): Promise<void> {
  s.play([architectSpec], { holdModerator: true })
  const file = await s.sessionFile()
  await s.send(`/mega-slam ${s.fx.plan}`)
  await s.held('mod')
  assert.ok(existsSync(file), `the session file exists before the restart: ${file}`)
  console.log('SESSION FILE before restart:', file, statSync(file).size, 'bytes')
  assert.equal(await s.model(), 'mega-slam', 'the null model before the restart')
  const opens = s.opens()
  await s.restart(file)
  await s.reopened(opens)
  assert.equal(await s.model(), 'mega-slam', 'the null model after the restart')
  assert.equal(await s.sessionFile(), file, 'the same session file')
  s.release('mod')
  await s.confirmSetup()
  await s.phase('waiting')
  assertSetUp(s)
}
rpc(
  import.meta.url,
  'core 12: a restart of the terminal Pi on the session file',
  restartRpc,
  CORE
)
