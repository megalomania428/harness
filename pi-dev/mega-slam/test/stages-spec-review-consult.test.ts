// cspell:ignore ревьюерам
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test } from 'node:test'
import type { AgentAnswer, RequestSpec, StageContext } from '../src/core/stage.ts'
import {
  consultAnswer, consultFailure, startConsult, type ConsultConfig, type Consulted
} from '../src/stages/spec-review/consult.ts'
import { DECLINED } from '../src/stages/spec-review/run.ts'
import { tempDir, write } from './helpers.ts'
const CONFIG: ConsultConfig = {
  stageNo: '2',
  role: 'reviewer',
  prefix: 'spec-review',
  template: { stage: 'spec-review', name: 'reviewer-consult' }
}
const REVIEWERS = [
  { model: 'fake/worker:medium', name: 'worker' },
  { model: 'fake/lead:high', name: 'lead' }
]
interface Fake {
  ctx: StageContext
  sent: RequestSpec[]
  events: string[]
  runDir: string
}
async function fake (): Promise<Fake> {
  const runDir = await tempDir()
  const sent: RequestSpec[] = []
  const events: string[] = []
  const ctx = {
    state: { runDir },
    ledger: { event: async (text: string) => { events.push(text) } },
    request: async (spec: RequestSpec) => { sent.push(spec) }
  } as unknown as StageContext
  return { ctx, sent, events, runDir }
}
async function started (run: Fake, reviewers = REVIEWERS): Promise<Consulted> {
  return await startConsult(run.ctx, {
    n: 3,
    key: 'review-2-01-worker.md:1#2',
    question: 'спор',
    inputs: '`/run/task.md`',
    reviewers
  }, CONFIG)
}
function answer (spec: RequestSpec, path: string): AgentAnswer {
  return {
    agentKey: `reviewer/${spec.model}`,
    role: 'reviewer',
    model: spec.model,
    purpose: spec.purpose,
    value: { path },
    text: ''
  }
}
function working (step: Consulted): Extract<Consulted, { kind: 'working' }> {
  if (step.kind === 'working') return step
  throw new Error(`шаг ${step.kind}, а не working`)
}
void test('a consultation asks each reviewer for its own file', async () => {
  const run = await fake()
  const step = working(await started(run))
  assert.deepEqual(run.sent.map((spec) => spec.data.consult_path), [
    join(run.runDir, 'consult-2-03-worker.md'), join(run.runDir, 'consult-2-03-lead.md')
  ])
  assert.deepEqual(run.sent.map((spec) => spec.template),
    [CONFIG.template, CONFIG.template])
  assert.equal(run.sent[0].data.question, 'спор')
  assert.equal(step.consultation.voices.length, 2)
})
void test('the arguments go to the architect once every reviewer answered', async () => {
  const run = await fake()
  let step = await started(run)
  for (const spec of [...run.sent]) {
    await write(spec.data.consult_path, 'ЗА – довод\n')
    step = await consultAnswer(run.ctx, working(step).consultation,
      answer(spec, spec.data.consult_path), CONFIG)
  }
  assert.equal(step.kind, 'over')
  const event = step.kind === 'over' ? step.event : ''
  assert.ok(event.includes(join(run.runDir, 'consult-2-03-worker.md')))
  assert.ok(event.includes(join(run.runDir, 'consult-2-03-lead.md')))
  assert.ok(event.includes('вопреки ревьюерам'))
})
void test('a reviewer that keeps a refused file leaves the consultation', async () => {
  const run = await fake()
  let step = await started(run, REVIEWERS.slice(0, 1))
  const spec = run.sent[0]
  for (let left = 4; left > 0; left--) {
    step = await consultAnswer(run.ctx, working(step).consultation,
      answer(spec, spec.data.consult_path), CONFIG)
    if (left > 1) assert.equal(step.kind, 'working')
  }
  assert.equal(run.sent.length, 4)
  assert.ok(run.sent[1].preface?.startsWith('Регламент вернул ответ'))
  assert.equal(step.kind, 'over')
  const event = step.kind === 'over' ? step.event : ''
  assert.ok(event.includes('Доводов нет'))
  assert.ok(event.includes('Без доводов: worker'))
})
void test('without reviewers the architect decides alone at once', async () => {
  const run = await fake()
  const step = await started(run, [])
  assert.equal(run.sent.length, 0)
  assert.equal(step.kind, 'over')
  assert.ok(step.kind === 'over' && step.event.includes('Доводов нет'))
})
void test('a failed model leaves, a declined launch pauses the run', async () => {
  const run = await fake()
  const step = working(await started(run))
  const failure = (reason: string): Parameters<typeof consultFailure>[2] =>
    ({ agentKey: 'reviewer/fake/worker:medium', purpose: run.sent[0].purpose, reason })
  assert.equal(await consultFailure(run.ctx, step.consultation, failure(DECLINED)),
    undefined)
  const left = await consultFailure(run.ctx, step.consultation, failure('модель упала'))
  assert.equal(left?.kind, 'working')
  assert.equal(left?.kind === 'working' && left.consultation.voices[0].state, 'failed')
})
