// The stand scenario core 1 in the terminal TUI.
import assert from 'node:assert/strict'
import { assertSetUp, tui, type Tui } from '../lib/harness.ts'
import { CORE, architectSpec, moderators } from './helpers.ts'
// 1: the terminal TUI: /mega-slam <plan> with the stub passes the setup of the moderator
// with the form confirmed in the regulation session.
async function tuiSetup (s: Tui): Promise<void> {
  s.play([architectSpec])
  await s.send(`/mega-slam ${s.fx.plan}`)
  const screen = await s.waitScreen('the setup form', (text) =>
    text.includes('Настройка прогона') && text.includes('Подтвердить'), 120_000)
  console.log(`SCREEN (form):\n${screen}`)
  s.keys('Enter')
  const state = await s.phase('waiting')
  assertSetUp(s)
  assert.equal(state.phase, 'waiting')
  assert.equal(moderators(s), 1)
}
tui(import.meta.url, 'core 1: the setup with the form in the TUI', tuiSetup, CORE)
