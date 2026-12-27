// cspell:ignore спеки
// The shared parts of the scenarios of stage 3, from the stands of
// 20261224-03-executor-run and 20261224-06-report-check, on the real stages: the
// architect of stage 1 writes a spec with attachments, both reviewers approve it, the
// execution stage launches the executor and checks its report. The scenario files hold
// the scenario bodies.
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ARCH_HEAD, EXEC_HEAD, type Session } from '../lib/harness.ts'
import type { Rule } from '../lib/provider.ts'
interface ExecutionData {
  step: string
  run: {
    answer: { status: string }
    attachments: unknown[]
    fullCheck?: string
    returns: number
    snapshot: string
  }
}
export function rules (kind: string): Rule[] {
  const reviewer = {
    role: 'reviewer', dynamic: 'cycle-reviewer', kind: 'approve', first: 'worker'
  } as const
  const executor = {
    role: 'executor', has: EXEC_HEAD, dynamic: 'executor', kind
  } as const
  return [
    { id: 'arch-spec', role: 'architect', has: ARCH_HEAD, kind: 'spec', files: true },
    { id: 'rev-go', phase: 'start', ...reviewer },
    { id: 'rev-done', phase: 'after', ...reviewer },
    { id: 'exec-go', phase: 'start', ...executor },
    { id: 'exec-done', phase: 'after', ...executor }
  ]
}
export const PASSED = 'отчёт исполнителя 01 проверен, ждёт проверки архитектором'
// The line of the check goes to the ledger before the core saves the step.
export async function passed (s: Session): Promise<void> {
  await s.line(PASSED, 240_000)
  await s.settled('the saved step architect', (state) =>
    state.stage?.id === 'execution' &&
    (state.stage.data as ExecutionData).step === 'architect')
}
export function assignments (dir: string): string[] {
  return readdirSync(dir)
    .filter((name) => /^assignment-executor-3-.*\.md$/.test(name)).sort()
}
// The common part of both: the launch, the assignment with the spec set and the bundle
// of the attachments.
export function launchChecks (s: Session, text: string): ExecutionData {
  const dir = s.dir()
  const ledger = s.ledger()
  for (const line of ['версия спеки к выполнению', 'снимок T0', 'запуск исполнителя 01',
    'вложения спеки на месте', PASSED]) {
    assert.ok(ledger.includes(line), `the ledger has "${line}"`)
  }
  for (const part of [join(dir, 'spec-v01.md'), join(dir, 'spec-v01-files'),
    join(dir, 'spec-v01-replace.diff'), join(dir, 'report-executor-01.md'),
    join(dir, 'logs-executor-01')]) {
    assert.ok(text.includes(part), `the assignment has ${part}`)
  }
  assert.ok(!text.includes('{{'), 'no unfilled placeholder')
  const diff = readFileSync(join(dir, 'diff-01.patch'), 'utf8')
  assert.ok(diff.includes('README.md') && diff.includes('added.txt'), 'diff-01.patch')
  const state = s.now()
  const stage = state.stage
  assert.ok(stage !== undefined && stage.id === 'execution', 'the execution stage')
  const data = stage.data as ExecutionData
  assert.equal(data.step, 'architect')
  assert.equal(data.run.answer.status, 'DONE')
  assert.deepEqual(data.run.attachments, [])
  assert.ok(existsSync(join(dir, 'report-executor-01.md')), 'the stub wrote the report')
  assert.ok(existsSync(join(dir, 'logs-executor-01', '01-stand.log')), 'and the log')
  assert.equal(readFileSync(join(state.worktree.wtDir, 'added.txt'), 'utf8'),
    'a new file of the spec\n')
  return data
}
