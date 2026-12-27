// The stand scenario core 7 in the terminal RPC mode.
import assert from 'node:assert/strict'
import { AMEND_HEAD, type Rpc, rpc, type Web } from '../lib/harness.ts'
import {
  CORE, SPEC, amendAnswer, architect, askFirst, inspectAfterAnswers, scoutHold
} from './helpers.ts'
// 7: amend of an answer while the architect waits: it goes on by resume.
export async function amendWaiting (s: Rpc | Web): Promise<void> {
  s.play([
    askFirst,
    inspectAfterAnswers,
    { id: 'arch-amend', role: 'architect', has: AMEND_HEAD, json: SPEC },
    scoutHold
  ])
  await s.startRun()
  await s.pick('Какой путь выбрать?', 'Путь А')
  await s.held('scout')
  await amendAnswer(s)
  await s.line('действие архитектора по поправке: spec')
  await s.line('стенд: действие по поправке')
  const decisions = s.file('decisions.md')
  assert.ok(decisions.includes('## Поправка'), 'decisions.md has the amendment')
  assert.ok(decisions.includes('Путь Б'))
  const last = architect(s).at(-1)
  assert.ok(last?.lastUser.includes('поправка прогона'), 'the amendment assignment')
  assert.ok((last?.users ?? 0) >= 3, 'the same session continued by resume')
  s.release('scout')
}
rpc(import.meta.url, 'core 7: an amendment while the architect waits', amendWaiting, CORE)
