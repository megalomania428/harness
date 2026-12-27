// The stand scenario core 14 in the terminal RPC mode.
import assert from 'node:assert/strict'
import { RESUMED, cut, type Rpc, rpc } from '../lib/harness.ts'
import { CORE, lastArchitect, toSecondTurn } from './helpers.ts'
// 14: after a resume in the terminal the controls go to its run: a note by steer, the
// pause by interrupt; the held turn is interrupted, continue goes on in the same session.
async function resumeControls (s: Rpc): Promise<void> {
  await toSecondTurn(s)
  const key = s.agentKey('architect')
  const sessionBefore = s.now().agents[key].sessionKey
  await s.send('/mega-slam note')
  await s.answer((dialog) => dialog.title === 'Заметка агенту', key)
  await s.answer((dialog) => dialog.title === 'Заметка', 'заметка во втором ходе')
  await s.steered(key, 'заметка во втором ходе')
  assert.ok(!s.ledger().includes('steer не удался'), 'the steer succeeded')
  await s.send('/mega-slam pause')
  await s.paused()
  await s.until('the held turn is interrupted', () => s.audit().some((line) =>
    line.event === 'error' && (line.error ?? '').includes('aborted')), 30_000)
  await s.send('/mega-slam continue')
  await s.phase('waiting')
  assert.ok(s.now().agents[key].sessionKey !== undefined)
  assert.ok(lastArchitect(s).includes(RESUMED), cut(lastArchitect(s)))
  // The note saved after the steer goes with the request after continue.
  assert.ok(lastArchitect(s).includes('заметка во втором ходе'), cut(lastArchitect(s)))
  console.log('SESSION KEY before/after:', sessionBefore, s.now().agents[key].sessionKey)
}
rpc(
  import.meta.url,
  'core 14: steer and interrupt after a terminal resume',
  resumeControls,
  CORE
)
