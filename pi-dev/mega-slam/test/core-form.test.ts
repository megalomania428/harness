import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Theme } from '@earendil-works/pi-coding-agent'
import {
  askHuman, CUSTOM_LABEL, DONE_LABEL, FormState, questionsText, SKIP_LABEL
} from '../src/core/form.ts'
import type { Question } from '../src/core/questions.ts'
import { FakeUi } from './run-builder.ts'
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
void test('the dialogs ask every question with Custom and skipping', async () => {
  const ui = new FakeUi()
  ui.script.push('2. B', '1. X', '[x] 1. X', '2. Y', DONE_LABEL, 'сам')
  assert.deepEqual(await askHuman(ui.context, QUESTIONS), {
    one: { values: ['b'] }, many: { values: ['y'] }, free: { values: [], custom: 'сам' }
  })
  const skip = new FakeUi()
  skip.script.push(SKIP_LABEL, CUSTOM_LABEL, 'своё', '')
  assert.deepEqual(await askHuman(skip.context, QUESTIONS),
    { many: { values: [], custom: 'своё' } })
  const off = new FakeUi()
  off.script.push('1. A')
  assert.equal(await askHuman(off.context, QUESTIONS), undefined)
  assert.equal(await askHuman(undefined, QUESTIONS), undefined)
})
void test('the TUI form moves by tabs, picks, writes a custom answer and submits', () => {
  const form = new FormState(QUESTIONS)
  assert.equal(form.key('\x1b[B'), undefined)
  form.key('\r')
  assert.deepEqual(form.answers.one, { values: ['b'] })
  assert.equal(form.tab, 1)
  form.key('\r')
  form.key('\x1b[B')
  form.key('\r')
  assert.deepEqual(form.answers.many, { values: ['x', 'y'] })
  form.key('\t')
  form.key('\r')
  for (const char of 'ок') form.key(char)
  form.key('\x7f')
  form.key('й')
  form.key('\r')
  assert.deepEqual(form.answers.free, { values: [], custom: 'ой' })
  assert.equal(form.tab, 3)
  assert.equal(form.key('\x1b[13u'), 'submit')
  const cancel = new FormState(QUESTIONS)
  assert.equal(cancel.key('\x1b[27u'), 'cancel')
})
void test('the TUI form takes kitty repeats and ignores releases and other keys', () => {
  const form = new FormState(QUESTIONS)
  form.key('\x1b[1;1:2B')
  assert.equal(form.cursor, 1)
  form.key('\x1b[13;1:3u')
  assert.equal(form.tab, 0)
  form.key('\x1b[13;1:1u')
  assert.deepEqual(form.answers.one, { values: ['b'] })
  form.key('\x1b[9;2u')
  assert.equal(form.tab, 0)
  form.key('\t')
  form.key('\t')
  form.key('\r')
  for (const key of ['о', '\x1b[3~', '\x1b[H', '\x1bOP', 'к', '\x1b[200~ей\x1b[201~']) {
    form.key(key)
  }
  form.key('\r')
  assert.deepEqual(form.answers.free, { values: [], custom: 'окей' })
})
void test('the form shows the details of the options in every form', async () => {
  const detailed: Question[] = [{
    id: 'one',
    question: 'Один?',
    options: [{ value: 'a', label: 'A', detail: 'если тесты зелёные' }]
  }]
  const theme = {
    fg: (_color: string, text: string) => text, bold: (text: string) => text
  } as unknown as Theme
  const lines = new FormState(detailed).lines(theme, 60)
  assert.ok(lines.some((line) => line.includes('если тесты зелёные')))
  const ui = new FakeUi()
  ui.script.push('1. A – если тесты зелёные')
  assert.deepEqual(await askHuman(ui.context, detailed), { one: { values: ['a'] } })
  assert.ok(questionsText('Вопросы', detailed).includes('если тесты зелёные'))
})
