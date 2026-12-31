// The stand scenario core 18 in the terminal RPC mode.
import assert from 'node:assert/strict'
import {
  AMEND_HEAD, ANSWERS, ARCH_HEAD, SCOUT_HEAD, amendTask, type Rpc, rpc
} from '../lib/harness.ts'
import { CORE, FIRST_QUESTION } from './helpers.ts'
const SECOND_QUESTION = {
  id: 'q2',
  question: 'Продолжать без исполнителя?',
  options: [{ value: 'yes', label: 'Да' }]
}
// 18: the stop of an agent takes its open form down, and the next form comes up.
async function droppedForm (s: Rpc): Promise<void> {
  s.play([
    {
      id: 'arch-exec',
      role: 'architect',
      has: ARCH_HEAD,
      json: { action: 'inspect', mode: 'main', inquiry_path: '/tmp/executor.md' }
    },
    {
      id: 'exec-ask',
      role: 'executor',
      has: SCOUT_HEAD,
      json: { questions: [FIRST_QUESTION] }
    },
    {
      id: 'amend-stop',
      role: 'architect',
      has: AMEND_HEAD,
      max: 1,
      json: { action: 'stop', reason: 'исполнитель не нужен' }
    },
    {
      id: 'amend-ask',
      role: 'architect',
      has: AMEND_HEAD,
      json: { questions: [SECOND_QUESTION] }
    },
    {
      id: 'amend-none',
      role: 'architect',
      has: ANSWERS,
      json: { action: 'none', reason: 'дальше' }
    }
  ])
  await s.startRun()
  await s.until('the form of the executor', async () => (await s.dialogs())
    .some((dialog) => dialog.title.includes(FIRST_QUESTION.question)))
  const key = s.agentKey('executor')
  await amendTask(s, 'остановить исполнителя')
  await s.line(`${key}: остановлен`)
  await amendTask(s, 'спросить человека')
  // The answer to the first form never comes: the second shows all the same.
  await s.pick(SECOND_QUESTION.question, 'Да')
  await s.line('действие архитектора по поправке: none')
  await s.settled('no open question', (state) => state.prompts?.length === 0)
  assert.ok(s.notices.some((text) => text.includes(`Вопросы агента ${key}» снят`)))
}
rpc(
  import.meta.url,
  'core 18: a stop closes the form of its agent and the next one shows',
  droppedForm,
  CORE
)
