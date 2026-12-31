// The stand scenario coordinator 15 in pi-web.
import assert from 'node:assert/strict'
import { AMEND_HEAD, type Web, web } from '../lib/harness.ts'
import {
  COORDINATOR, askThenSpec, coordinatorAnswers, inspected, openPeer, reviewersHeld,
  toolResults
} from './helpers.ts'

const PROMPT = 'поправь прогон'
const QUESTION = 'questions-01.md: Какой путь выбрать?'
const NOTE = 'заметка тула архитектору'
const ANSWER = 'Путь А после разговора'

// coordinator 15: the coordinator leaves a note to the architect and amends an answer by
// its tool; the architect gets both with no form and no human.
async function acts (s: Web): Promise<void> {
  s.play([
    ...askThenSpec,
    {
      id: 'arch-amend',
      role: 'architect',
      has: AMEND_HEAD,
      json: { action: 'none', reason: 'поправка учтена' }
    },
    ...coordinatorAnswers()
  ])
  const top = { id: s.id, file: s.sessionPath }
  await openPeer(s)
  await s.confirmSetup()
  await inspected(s)
  await reviewersHeld(s)
  const agent = s.agentKey('architect')
  const call = (args: Record<string, unknown>): { name: string, args: typeof args } =>
    ({ name: 'mega_slam', args })
  s.script([
    { id: 'tool-status', has: PROMPT, max: 1, tool: call({ action: 'status' }) },
    {
      id: 'tool-note',
      has: PROMPT,
      phase: 'after',
      max: 1,
      tool: call({ action: 'note', agent, text: NOTE })
    },
    {
      id: 'tool-amend',
      has: PROMPT,
      phase: 'after',
      max: 1,
      tool: call({ action: 'amend', question: QUESTION, text: ANSWER })
    },
    { id: 'tool-done', has: PROMPT, phase: 'after', text: 'поправлено' },
    ...s.rules()
  ])
  await s.prompt(top.id, PROMPT)
  const [status, note, amend] = await toolResults(s, top.file, 3)
  for (const result of [status, note, amend]) {
    assert.equal(result.isError, false, result.text)
  }
  for (const part of [`- ${agent}`, `- ${QUESTION}`]) {
    assert.ok(status.text.includes(part), `${part} in ${status.text}`)
  }
  await s.line('действие архитектора по поправке: none', 60_000)
  const request = s.calls().find((item) => item.rule === 'arch-amend')
  assert.ok(request?.lastUser.includes(`Заметка координатора: ${NOTE}`),
    'the signed note rides with the request')
  assert.ok(request?.lastUser.includes(ANSWER), 'the request has the amendment')
  const decisions = s.file('decisions.md')
  const line = `- Новый ответ координатора ${top.id} (заменяет прежний): ${ANSWER}`
  assert.ok(decisions.includes(line), decisions)
  const told = `заметка для ${agent} от координатора ${top.id}: ${NOTE}`
  assert.ok(s.ledger().includes(told), told)
  await s.until('the end of the turn', () =>
    s.calls().some((item) => item.rule === 'tool-done'), 60_000)
  s.ownTurns = 4
}

web(import.meta.url, 'coordinator 15: the coordinator amends its run by the tool', acts,
  COORDINATOR)
