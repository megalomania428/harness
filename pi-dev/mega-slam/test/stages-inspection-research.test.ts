import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test } from 'node:test'
import type { StageContext } from '../src/core/stage.ts'
import { consultHandler } from '../src/stages/inspection/consult.ts'
import { RESEARCH } from '../src/stages/inspection/research.ts'
import { inspectHandler, precedentsHandler } from '../src/stages/inspection/scouts.ts'
import type { RemarkDb } from '../src/stages/spec-review/remarks.ts'
import { buildRun, MODEL, validSetup, WORKER } from './run-builder.ts'
// Only the table is imported: the handlers come with it, not with the stage module.
void test('the research table holds the scouts and the consultation', () => {
  assert.equal(RESEARCH.inspect, inspectHandler)
  assert.equal(RESEARCH.precedents, precedentsHandler)
  assert.equal(RESEARCH.consult, consultHandler)
})
// Stage 2 ended with a round of one reviewer: the other one had dropped out of it.
void test('the consultation of stage 3 goes to every reviewer of the setup', async () => {
  const files = ['review-2-01-worker.md', 'review-2-01-lead.md', 'review-2-02-worker.md']
  const db: RemarkDb = { files, remarks: [], criteria: [], deferred: [] }
  const built = await buildRun({
    stage: { id: 'execution', data: {} },
    setup: validSetup(),
    results: { 'spec-review': { db } }
  })
  const asked: string[] = []
  const ctx = {
    state: built.state,
    ledger: { event: async () => undefined },
    request: async ({ model }: { model: string }) => { asked.push(model) }
  } as unknown as StageContext
  const file = (name: string): string => join(built.runDir, `${name}-3-01.md`)
  await consultHandler.start(ctx,
    { action: 'consult', question_path: file('consult') }, {
      stageNo: '3',
      turn: 1,
      spec: join(built.runDir, 'spec-v01.md'),
      inquiry: file('inquiry'),
      questions: file('ask'),
      consult: file('consult'),
      facts: file('facts')
    })
  assert.deepEqual(asked, [WORKER, MODEL])
})
