// The stand scenario core 11 in the terminal RPC mode.
import assert from 'node:assert/strict'
import { observe, rpc, type Rpc } from '../lib/harness.ts'
import { CORE, architectHold, lastArchitect } from './helpers.ts'
// Nothing reaches an agent while the run is paused: a window before continue.
const PAUSED_NOTE_MS = 1500
// 11: pause interrupts the working agent, a note during the pause reaches it after
// continue.
async function pauseNote (s: Rpc): Promise<void> {
  s.play(architectHold)
  await s.startRun()
  await s.held('arch')
  await s.send('/mega-slam pause')
  await s.paused()
  const key = s.agentKey('architect')
  await s.send('/mega-slam note')
  await s.answer((dialog) => dialog.title === 'Заметка агенту', key)
  await s.answer((dialog) => dialog.title === 'Заметка', 'заметка на паузе')
  await observe(PAUSED_NOTE_MS)
  assert.ok(!s.calls().some((call) => call.lastUser.includes('заметка на паузе')),
    'nothing is delivered during the pause')
  await s.send('/mega-slam continue')
  await s.phase('waiting')
  assert.ok(lastArchitect(s).includes('заметка на паузе'), 'the note came after continue')
}
rpc(
  import.meta.url,
  'core 11: a note during the pause comes after continue',
  pauseNote,
  CORE
)
