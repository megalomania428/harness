// The stand scenario core 5 in the terminal TUI.
import assert from 'node:assert/strict'
import { readdirSync } from 'node:fs'
import {
  ANSWERS, ARCH_HEAD, answerQuestions, launch, type Tui, tui, type Web
} from '../lib/harness.ts'
import { CORE, FIRST_QUESTION, SPEC, architect } from './helpers.ts'
const QUESTION_SET = {
  questions: [FIRST_QUESTION, { id: 'q2', question: 'Что ещё учесть?' }]
}
// 5: questions of an agent as a json block: the form, the answers back to the same
// session, the answers in decisions.md.
export async function questions (s: Web | Tui): Promise<void> {
  s.play([
    { id: 'arch-ask', role: 'architect', has: ARCH_HEAD, json: QUESTION_SET },
    { id: 'arch-after-answers', role: 'architect', has: ANSWERS, json: SPEC }
  ])
  await launch(s)
  await answerQuestions(s)
  await s.phase('waiting')
  const decisions = s.file('decisions.md')
  console.log(`DECISIONS:\n${decisions}`)
  assert.ok(decisions.split('\n').includes('   - Выбранный вариант: «Путь Б»'),
    'the choice')
  assert.ok(decisions.includes('учесть всё'), 'the free answer is in decisions.md')
  assert.ok(readdirSync(s.dir()).some((name) => /^questions-\d+\.md$/.test(name)),
    'questions-NN.md is written')
  const calls = architect(s)
  assert.equal(calls.length, 2)
  assert.ok(calls[1].users >= 2, 'the answers came to the same session')
}
tui(import.meta.url, 'core 5: questions of an agent as a form', questions, CORE)
