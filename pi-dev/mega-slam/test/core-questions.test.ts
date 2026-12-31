import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  answersForAgent, appendDecisions, checkQuestions, questionsPath, writeQuestions,
  type Question
} from '../src/core/questions.ts'
import { tempDir } from './helpers.ts'
const QUESTIONS: Question[] = [
  {
    id: 'one',
    question: 'Один?',
    options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }]
  },
  {
    id: 'many',
    question: 'Много?',
    multiple: true,
    options: [{ value: 'x', label: 'X' }, { value: 'y', label: 'Y' }]
  },
  { id: 'free', question: 'Свободно?' }
]
void test('a question id that every object inherits is refused', () => {
  for (const id of ['constructor', '__proto__', 'toString']) {
    assert.deepEqual(checkQuestions({ questions: [{ id, question: 'Как?' }] }),
      { ok: false, problems: [`$.questions: reserved ids ${id}`] })
  }
})
void test('questions and answers land in the run files as in the skill', async () => {
  const dir = await tempDir()
  const file = questionsPath(dir, 3)
  assert.equal(file, join(dir, 'questions-03.md'))
  await writeQuestions(file, 'Вопросы', QUESTIONS)
  const text = await readFile(file, 'utf8')
  const body = text.slice(text.indexOf('```json\n') + 8, text.lastIndexOf('```'))
  assert.deepEqual(JSON.parse(body), { questions: QUESTIONS })
  const answers = { one: { values: ['a'] }, free: { values: [], custom: 'да' } }
  const decisions = join(dir, 'decisions.md')
  await appendDecisions(decisions, 'questions-03.md', QUESTIONS, answers)
  const written = await readFile(decisions, 'utf8')
  assert.ok(written.includes(
    '1. Один?\n   - Выбранный вариант: «A»\n   - Ответ пользователя: selected a'))
  assert.ok(written.includes('   - Ответ пользователя: без ответа'))
  assert.ok(written.includes('custom: "да"'))
  assert.deepEqual(JSON.parse(answersForAgent(QUESTIONS, answers)).answers[1],
    { id: 'many', answered: false })
})
