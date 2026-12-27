// The stand scenario core 13 in pi-web.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { assertSetUp, type Web, web } from '../lib/harness.ts'
import { CORE, architectSpec } from './helpers.ts'
// 13: the same with pi-web: both processes end and start again. The restart may end the
// held turn of the moderator child session and pause the run: continue goes on then.
async function restartWeb (s: Web): Promise<void> {
  s.play([architectSpec], { holdModerator: true })
  await s.send(`/mega-slam ${s.fx.plan}`)
  await s.held('mod')
  assert.ok(existsSync(s.sessionPath), 'the session file exists before the restart')
  assert.equal(await s.model(), 'mega-slam', 'the null model before the restart')
  const opens = s.opens()
  await s.restart()
  await s.status()
  await s.reopened(opens)
  assert.equal(await s.model(), 'mega-slam', 'the null model after the restart')
  s.release('mod')
  let continued = false
  await s.until('the setup is confirmed', async () => {
    if (s.state()?.paused !== undefined && !continued) {
      continued = true
      await s.send('/mega-slam continue')
    }
    const form = (await s.dialogs()).find((dialog) =>
      dialog.title.startsWith('Настройка прогона'))
    if (form !== undefined) await s.respond(form, 'Подтвердить')
    return s.ledger().includes('настройка подтверждена')
  }, 120_000)
  await s.phase('waiting')
  assertSetUp(s)
  console.log('CONTINUED after the restart:', continued)
}
web(import.meta.url, 'core 13: a restart of pi-web on the session file', restartWeb, CORE)
