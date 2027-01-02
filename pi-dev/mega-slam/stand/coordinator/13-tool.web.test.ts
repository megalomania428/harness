// The stand scenario coordinator 13 in pi-web.
import assert from 'node:assert/strict'
import { type Web, web } from '../lib/harness.ts'
import { QUESTIONS } from '../lib/questions.ts'
import {
  COORDINATOR, askThenSpec, coordinatorAnswers, inspected, openPeer, reviewersHeld,
  toolResults
} from './helpers.ts'

const CARD = 'mega-slam.questions'

// coordinator 13: the coordinator reads the state of its run and the open question by the
// tool, without naming the run, and then answers the question.
async function reads (s: Web): Promise<void> {
  const [answer, answered] = coordinatorAnswers()
  s.play([
    ...askThenSpec,
    {
      id: 'tool-status',
      has: CARD,
      max: 1,
      hold: 'coord',
      tool: { name: 'mega_slam', args: { action: 'status' } }
    },
    {
      id: 'tool-questions',
      has: CARD,
      phase: 'after',
      max: 1,
      tool: { name: 'mega_slam', args: { action: 'questions' } }
    },
    { ...answer, phase: 'after' },
    answered
  ])
  const file = s.sessionPath
  const peer = await openPeer(s)
  await s.confirmSetup()
  await s.held('coord', 180_000)
  // The question reaches the coordinator before the run saves its request id.
  const requestId = await s.settled('the saved request id', (state) =>
    state.prompts?.[0]?.peer?.requestId)
  const { runRel } = s.now()
  s.release('coord')
  const [status, questions] = await toolResults(s, file, 2)
  assert.equal(status.isError, false, status.text)
  for (const part of [`mega-slam: ${runRel}`, 'фаза: stage (inspection)',
    'ждут ответа: 1', `каталог: ${s.dir()}`, `сессия регламента: ${peer}`]) {
    assert.ok(status.text.includes(part), `${part} in ${status.text}`)
  }
  assert.equal(questions.isError, false, questions.text)
  for (const part of [`ждёт ответа этой сессии (запрос ${requestId})`,
    'questions-01.md']) {
    assert.ok(questions.text.includes(part), `${part} in ${questions.text}`)
  }
  const body = /```json\n([\s\S]*?)\n```/.exec(questions.text)?.[1]
  assert.ok(body !== undefined, questions.text)
  assert.deepEqual(JSON.parse(body), QUESTIONS)
  await inspected(s)
  assert.ok(s.file('decisions.md').includes('   - Ответ координатора: selected b'))
  await reviewersHeld(s)
}

web(import.meta.url, 'coordinator 13: the coordinator reads its run by the tool', reads,
  COORDINATOR)
