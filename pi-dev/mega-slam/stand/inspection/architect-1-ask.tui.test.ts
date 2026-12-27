// The stand scenario architect 1 in the terminal TUI.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { ARCH_HEAD, answerQuestions, launch, type Session, tui } from '../lib/harness.ts'
import { architect, assertExit, holdReviewers } from './helpers.ts'
const ANSWERED = 'Пришли ответы пользователя на вопросы'
// architect 1 and 2: the questions form, the answer, the spec in one architect session.
export async function askThenSpec (s: Session): Promise<void> {
  s.play([
    { id: 'arch-ask', role: 'architect', has: ARCH_HEAD, kind: 'ask' },
    { id: 'arch-spec', role: 'architect', has: ANSWERED, kind: 'spec' },
    holdReviewers
  ])
  await launch(s)
  await answerQuestions(s)
  await assertExit(s)
  const dir = s.dir()
  assert.ok(existsSync(join(dir, 'questions-01.md')), 'questions-01.md')
  assert.ok(existsSync(join(dir, 'ask-01.md')), 'ask-01.md')
  const decisions = s.file('decisions.md')
  console.log(`DECISIONS:\n${decisions}`)
  assert.ok(decisions.includes('учесть всё'), 'the free answer in decisions.md')
  assert.ok(decisions.split('\n').includes('   - Выбранный вариант: «Путь Б»'),
    'the choice')
  const keys = Object.keys(s.now().agents).filter((key) => key.startsWith('architect'))
  assert.equal(keys.length, 1, 'one architect session')
  const calls = architect(s)
  assert.equal(calls.length, 2)
  assert.ok(calls[0].lastUser.includes('на месте'), 'user_presence on the first turn')
  assert.ok(calls[0].lastUser.includes('ask-01.md'), 'the questions path of turn 01')
  assert.ok(calls[0].lastUser.includes('spec-v01.md'), 'the spec path of turn 01')
  assert.ok(calls[1].lastUser.includes('ask-01.md'), 'the event names ask-01.md')
  assert.ok(calls[1].users >= 2, 'the same session')
}
tui(import.meta.url, 'architect 1: the questions form, the answer, the spec', askThenSpec)
