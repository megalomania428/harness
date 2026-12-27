// The stand scenario core 6 in the terminal TUI.
import assert from 'node:assert/strict'
import { ARCH_HEAD, launch, type Tui, tui, type Web } from '../lib/harness.ts'
import { CORE, SPEC, architect } from './helpers.ts'
// 6: contact_supervisor: the form shows the request, the answer reaches the same turn.
export async function contact (s: Web | Tui): Promise<void> {
  s.play([
    {
      id: 'arch-contact',
      role: 'architect',
      has: ARCH_HEAD,
      tool: {
        name: 'contact_supervisor',
        args: { reason: 'need_decision', message: 'Нужно решение: путь А или Б?' }
      }
    },
    {
      id: 'arch-contact-after',
      role: 'architect',
      has: ARCH_HEAD,
      phase: 'after',
      json: SPEC
    }
  ])
  await launch(s)
  if (s.mode === 'tui') {
    // The card of pi-subagents shows the request before the form: only the form has the
    // row of a custom answer.
    const form = await s.waitScreen('the supervisor form', (text) =>
      text.includes('Нужно решение') && text.includes('Свой ответ…'), 120_000)
    console.log(`SCREEN (supervisor):\n${form}`)
    s.keys('Enter')
    await s.waitScreen('the custom row', (text) => text.includes('✎'))
    await s.type('путь Б')
    s.keys('Enter')
    await s.waitScreen('the submit tab', (text) => text.includes('Отправить'))
    s.keys('Enter')
  } else {
    await s.answer((dialog) => dialog.title.includes('Нужно решение'), 'путь Б')
  }
  await s.phase('waiting')
  const calls = architect(s)
  assert.equal(calls.length, 2)
  assert.ok(calls[1].results.includes('путь Б'),
    `the answer is the result of the tool in the same turn: ${calls[1].results}`)
  assert.equal(calls[1].lastUser, calls[0].lastUser, 'the same turn')
}
tui(
  import.meta.url, 'core 6: contact_supervisor answered in the same turn', contact, CORE
)
