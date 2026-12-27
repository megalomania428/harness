// cspell:ignore скауту
// The stand scenario core 8 in the terminal RPC mode.
import assert from 'node:assert/strict'
import { AMEND_HEAD, type Rpc, rpc, type Web } from '../lib/harness.ts'
import {
  CORE, SPEC, amendAnswer, architect, askFirst, inspectAfterAnswers, scoutHold
} from './helpers.ts'
// 8: a note to a working agent goes by steer, to a waiting one with its next request.
export async function notes (s: Rpc | Web): Promise<void> {
  s.play([
    askFirst,
    inspectAfterAnswers,
    { id: 'arch-amend', role: 'architect', has: AMEND_HEAD, json: SPEC },
    scoutHold,
    {
      id: 'scout-note',
      role: 'scout',
      has: 'Заметка человека',
      json: { status: 'DONE', summary: 'заметка учтена' }
    }
  ])
  await s.startRun()
  await s.pick('Какой путь выбрать?', 'Путь А')
  await s.held('scout')
  const scoutKey = s.agentKey('scout')
  const architectKey = s.agentKey('architect')
  await s.send('/mega-slam note')
  await s.answer((dialog) => dialog.title === 'Заметка агенту', scoutKey)
  await s.answer((dialog) => dialog.title === 'Заметка', 'заметка скауту')
  // The turn goes on until the steer: a finished turn would turn the steer down.
  await s.steered(scoutKey, 'заметка скауту')
  s.release('scout')
  await s.until('the scout got the note after its turn', () => s.calls().some((call) =>
    call.role === 'scout' && call.lastUser.includes('Заметка человека: заметка скауту')))
  assert.ok(!s.ledger().includes('steer не удался'), 'the steer succeeded')
  // The architect waits: its note rides with the next request.
  await s.send('/mega-slam note')
  await s.answer((dialog) => dialog.title === 'Заметка агенту', architectKey)
  await s.answer((dialog) => dialog.title === 'Заметка', 'заметка архитектору')
  await amendAnswer(s)
  await s.until('the architect request carried the note', () =>
    architect(s).some((call) => call.lastUser.includes('заметка архитектору')))
}
rpc(import.meta.url, 'core 8: notes by steer and with the next request', notes, CORE)
