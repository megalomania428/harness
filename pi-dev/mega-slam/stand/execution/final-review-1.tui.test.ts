// cspell:ignore ревью спеки спека эксперта академия
// The stand scenario final-review 1 in the terminal TUI.
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { assertSetUp, launch, type Session, tui } from '../lib/harness.ts'
import { finalRules, FINAL_ROUND, type ExecutionData } from './helpers.ts'
const PASSED_REVIEW = 'финальное ревью пройдено, ждёт коммита'
// final-review 1 and 2: the reviewers approve the accepted work, the expert gives one
// remark, the executor fixes it by a spec of fixes and one recheck closes the review:
// by the expert for a CRIT, by a reviewer for a WARN.
export async function finalReview (s: Session, severity: 'CRIT' | 'WARN'): Promise<void> {
  s.play(finalRules(severity))
  await launch(s)
  await s.line(PASSED_REVIEW, 420_000)
  await s.settled('the saved step reviewed', (state) =>
    state.stage?.id === 'execution' &&
    (state.stage.data as ExecutionData).step === 'reviewed')
  const dir = s.dir()
  const ledger = s.ledger()
  const crit = severity === 'CRIT'
  const recheck = `recheck-4-02-01-${crit ? 'lead' : 'worker'}.md`
  const taken = crit ? 'эксперт lead' : 'worker вместо эксперта'
  for (const line of [FINAL_ROUND, 'этап 4, раунд 02: академия',
    'архитектор: спека исправлений fix-spec-01.md, исполнитель',
    'запуск исполнителя 02: ', 'отчёт исполнителя 02 прошёл проверку: статус DONE',
    'работа принята архитектором: исполнитель 02',
    `перепроверка ${recheck}: ${taken} – review-4-02-lead.md:1`, PASSED_REVIEW]) {
    assert.ok(ledger.includes(line), `the ledger has "${line}"`)
  }
  for (const name of ['review-4-01-worker.md', 'review-4-01-lead.md',
    'plan-reviewer-4-01-worker.md', 'review-4-02-lead.md', 'plan-expert-4-02-lead.md',
    recheck]) {
    assert.ok(existsSync(join(dir, name)), `the run has ${name}`)
  }
  const change = readFileSync(join(dir, 'diff-02-from-01.patch'), 'utf8')
  assert.ok(change.includes('fixed.txt') && !change.includes('added.txt'), 'the change')
  const state = s.now()
  const data = state.stage?.data as ExecutionData
  assert.equal(data.approved?.snapshot, data.run.snapshot)
  assert.equal(data.approved?.diff, join(dir, 'diff-02.patch'))
  assert.equal(readFileSync(join(state.worktree.wtDir, 'fixed.txt'), 'utf8'),
    'fixed by the fixer\n')
  const calls = (rule: string): number =>
    s.calls().filter((call) => call.rule === rule).length
  assert.equal(calls('exp-recheck-go'), crit ? 1 : 0, 'the rechecks of the expert')
  assert.equal(calls('rev-recheck-go'), crit ? 0 : 1, 'the rechecks of a reviewer')
  // A session that went on holds the messages of its earlier turns.
  for (const rule of ['final-rev-go', 'exec-fix-go']) {
    const turns = s.calls().filter((call) => call.rule === rule)
    assert.ok(turns.length > 0 && turns.every((call) => call.users > 1),
      `${rule} goes on in its session`)
  }
  const sessions = { reviewer: 2, expert: 1, executor: 1 }
  for (const [role, count] of Object.entries(sessions)) {
    const agents = Object.keys(state.agents).filter((key) => key.startsWith(`${role}/`))
    assert.equal(agents.length, count, `the agents of ${role}`)
  }
  const assignments = readdirSync(dir)
    .filter((name) => /^assignment-[a-z]+-4-/.test(name))
  assert.equal(assignments.length, 6, 'the assignments of stage 4')
  for (const name of assignments) {
    assert.ok(!readFileSync(join(dir, name), 'utf8').includes('{{'), name)
  }
  assertSetUp(s)
}
tui(
  import.meta.url,
  'final-review 1: a CRIT of the academy is fixed and rechecked by its expert',
  async (s) => { await finalReview(s, 'CRIT') }
)
