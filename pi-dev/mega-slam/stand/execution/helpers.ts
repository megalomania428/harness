// cspell:ignore спеки доработчик
// The shared parts of the scenarios of stage 3, from the stands of
// 20261224-03-executor-run and 20261224-06-report-check, on the real stages: the
// architect of stage 1 writes a spec with attachments, both reviewers approve it, the
// execution stage launches the executor, checks its report and asks the architect to
// check the run. The scenario files hold the scenario bodies.
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  ARCH_HEAD, CHECK_HEAD, COMMIT_HEAD, EXEC_CHECK_HEAD, EXEC_FIX_HEAD, EXEC_HEAD,
  EXPERT_HEAD, EXPERT_RECHECK_HEAD, FINAL_ARCH_HEAD, FINAL_HEAD, FINAL_RECHECK_HEAD,
  FINAL_REPEAT_HEAD, FIXER_HEAD, git, type Session
} from '../lib/harness.ts'
import type { Rule } from '../lib/provider.ts'
export interface ExecutionData {
  step: string
  diffs: number
  run: {
    n: string
    model: string
    answer: { status: string }
    attachments: unknown[]
    fullCheck?: string
    returns: number
    snapshot: string
    reportPath: string
    fix?: { path: string, complexity: string }
  }
  approved?: { snapshot: string, diff: string }
}
export const MESSAGE = 'add the files of the stand'
// The executor of the kind; the check by the architect holds, so the scenarios of the
// executor end at its turn.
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
    { id: 'exec-done', phase: 'after', ...executor },
    { id: 'check-hold', role: 'architect', has: CHECK_HEAD, hold: 'check' }
  ]
}
// The two rules of an agent whose turn is a tool call and then its answer.
export function turn (id: string, rule: Omit<Rule, 'id' | 'phase'>): Rule[] {
  return [
    { id: `${id}-go`, phase: 'start', ...rule },
    { id: `${id}-done`, phase: 'after', ...rule }
  ]
}
// The check by the architect sends a spec of fixes to the simple fixer and accepts the
// run of the fixer; it comes before the hold of rules. The reviewers of the final
// review hold, so the scenario ends at its first round.
export function fixRules (): Rule[] {
  return [
    { id: 'check', role: 'architect', has: CHECK_HEAD, kind: 'check' },
    ...turn('fix', { role: 'fixer', has: FIXER_HEAD, dynamic: 'fixer' }),
    { id: 'final-hold', role: 'reviewer', has: FINAL_HEAD, hold: 'final' },
    ...rules('')
  ]
}
// The architect accepts every run, the reviewers approve, the expert gives one remark
// of the severity or approves too, the architect of the final review sends the remark to
// the executor and the recheck takes the fix. The executor makes the full check and the
// moderator names the commit. They come before the rules without a heading, and the
// later rounds before the first, whose heading their assignment has too.
export function finalRules (severity: string): Rule[] {
  const final = { dynamic: 'final' } as const
  return [
    { id: 'accept', role: 'architect', has: CHECK_HEAD, json: { result: 'accept' } },
    { id: 'final-arch', role: 'architect', has: FINAL_ARCH_HEAD, kind: 'final' },
    ...turn('rev-recheck',
      { role: 'reviewer', has: FINAL_RECHECK_HEAD, kind: 'recheck', ...final }),
    ...turn('exp-recheck',
      { role: 'expert', has: EXPERT_RECHECK_HEAD, kind: 'recheck', ...final }),
    ...turn('final-repeat',
      { role: 'reviewer', has: FINAL_REPEAT_HEAD, kind: 'repeat', ...final }),
    ...turn('final-rev',
      { role: 'reviewer', has: FINAL_HEAD, kind: 'approve', ...final }),
    ...turn('final-exp',
      { role: 'expert', has: EXPERT_HEAD, kind: severity, ...final }),
    ...turn('exec-fix', { role: 'executor', has: EXEC_FIX_HEAD, dynamic: 'fixer' }),
    ...turn('exec-check',
      { role: 'executor', has: EXEC_CHECK_HEAD, dynamic: 'full-check' }),
    { id: 'commit', role: 'moderator', has: COMMIT_HEAD, json: { message: MESSAGE } },
    ...rules('')
  ]
}
export const PASSED = 'запрос архитектору на проверку: исполнитель 01'
export const ACCEPTED = 'работа принята архитектором: доработчик 01'
export const FINAL_ROUND = 'этап 4, раунд 01: финальное ревью'
// The request of the check goes to the ledger before the core saves the step.
export async function passed (s: Session): Promise<void> {
  await s.line(PASSED, 240_000)
  await s.held('check', 60_000)
  await s.settled('the saved step architect', (state) =>
    state.stage?.id === 'execution' &&
    (state.stage.data as ExecutionData).step === 'architect')
}
// The run is over: one commit on top of the start of the run holds the tree the final
// review passed last, and nothing is left in the worktree. Returns that tree.
export async function committed (s: Session): Promise<string> {
  await s.line('итог прогона: WT_DIR', 420_000)
  const state = await s.phase('done')
  const { wtDir, branch, commit } =
    state.results.execution as Record<'wtDir' | 'branch' | 'commit', string>
  const read = (...args: string[]): string => git(wtDir, ...args).trim()
  assert.equal(state.committed, true)
  assert.equal(read('rev-parse', 'HEAD'), commit)
  assert.equal(read('rev-parse', 'HEAD^'), git(s.fx.work, 'rev-parse', 'HEAD').trim())
  assert.equal(read('log', '-1', '--format=%B'), MESSAGE)
  assert.equal(read('status', '--short'), '')
  const ledger = s.ledger()
  const passes = [...ledger.matchAll(/финальное ревью пройдено: снимок ([0-9a-f]+)/g)]
  const tree = passes.at(-1)?.[1] ?? ''
  assert.equal(read('rev-parse', 'HEAD^{tree}'), tree)
  for (const line of [`итог прогона: WT_DIR ${wtDir}, ветка ${branch}, коммит ${commit}`,
    'решено без тебя: нет', 'этап execution: выход']) {
    assert.ok(ledger.includes(line), `the ledger has "${line}"`)
  }
  return tree
}
export function assignments (dir: string, role = 'executor'): string[] {
  return readdirSync(dir)
    .filter((name) => name.startsWith(`assignment-${role}-3-`) && name.endsWith('.md'))
    .sort()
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
  const checks = assignments(dir, 'architect')
  assert.equal(checks.length, 1, 'one check by the architect')
  const check = readFileSync(join(dir, checks[0]), 'utf8')
  const lastDiff = join(dir, `diff-${String(data.diffs).padStart(2, '0')}.patch`)
  for (const part of ['Запуск: исполнитель 01', lastDiff,
    join(dir, 'fix-spec-01.md'), join(dir, 'inquiry-3-01.md')]) {
    assert.ok(check.includes(part), `the check has ${part}`)
  }
  return data
}
