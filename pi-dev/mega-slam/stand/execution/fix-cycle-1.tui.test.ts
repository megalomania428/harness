// cspell:ignore доработчик доработчика доработчику спека
// The stand scenario fix-cycle 1 in the terminal TUI.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { assertSetUp, launch, type Session, tui } from '../lib/harness.ts'
import {
  ACCEPTED, assignments, FINAL_ROUND, fixRules, type ExecutionData
} from './helpers.ts'
interface ModelChoice { id: string, thinking: string }
// fix-cycle 1 and 2: the architect sends a spec of fixes to the simple fixer, the report
// of the fixer passes, the second check accepts the work and the final review starts.
export async function fixCycle (s: Session): Promise<void> {
  s.play(fixRules())
  await launch(s)
  await s.line(ACCEPTED, 300_000)
  await s.line(FINAL_ROUND, 60_000)
  await s.settled('the saved step final', (state) =>
    state.stage?.id === 'execution' &&
    (state.stage.data as ExecutionData).step === 'final')
  const dir = s.dir()
  const ledger = s.ledger()
  for (const line of ['запрос архитектору на проверку: исполнитель 01',
    'архитектор: спека исправлений fix-spec-01.md, доработчик simple',
    'запуск доработчика 01 (simple)', 'вложения спеки исправлений на месте',
    'отчёт доработчика 01 прошёл проверку: статус DONE',
    'запрос архитектору на проверку: доработчик 01', FINAL_ROUND]) {
    assert.ok(ledger.includes(line), `the ledger has "${line}"`)
  }
  const fixers = assignments(dir, 'fixer')
  assert.equal(fixers.length, 1, 'one assignment of the fixer')
  const fixer = readFileSync(join(dir, fixers[0]), 'utf8')
  for (const part of [join(dir, 'fix-spec-01.md'), join(dir, 'report-fixer-01.md'),
    join(dir, 'logs-fixer-01'), 'нет fixed.txt']) {
    assert.ok(fixer.includes(part), `the fixer assignment has ${part}`)
  }
  assert.ok(!fixer.includes('{{'), 'no unfilled placeholder')
  const checks = assignments(dir, 'architect')
    .map((name) => readFileSync(join(dir, name), 'utf8'))
  assert.equal(checks.length, 2, 'two checks by the architect')
  const second = checks.find((text) => text.includes('Запуск: доработчик 01'))
  assert.ok(second !== undefined, 'the second check names the fixer run')
  for (const part of [join(dir, 'diff-02.patch'), join(dir, 'diff-02-round.patch'),
    join(dir, 'fix-spec-02.md'), join(dir, 'inquiry-3-02.md')]) {
    assert.ok(second.includes(part), `the second check has ${part}`)
  }
  const round = readFileSync(join(dir, 'diff-02-round.patch'), 'utf8')
  assert.ok(round.includes('fixed.txt') && !round.includes('added.txt'), 'the round')
  const whole = readFileSync(join(dir, 'diff-02.patch'), 'utf8')
  assert.ok(whole.includes('fixed.txt') && whole.includes('added.txt'), 'from T0')
  const state = s.now()
  const data = state.stage?.data as ExecutionData
  assert.equal(data.run.n, '01')
  assert.equal(data.run.fix?.complexity, 'simple')
  const setup = state.setup as { models: { fixer_simple: ModelChoice[] } }
  const first = `${setup.models.fixer_simple[0].id}:` +
    setup.models.fixer_simple[0].thinking
  assert.equal(data.run.model, first, 'the first model of fixer_simple')
  assert.ok(
    ledger.includes(`запуск доработчика 01 (simple): ${first}, fix-spec-01.md`),
    'the ledger names the model of the fixer launch')
  assert.ok(`fixer/${first}` in state.agents, 'the fixer agent of that model')
  assert.equal(data.run.fix?.path, join(dir, 'fix-spec-01.md'))
  assert.equal(data.run.reportPath, join(dir, 'report-fixer-01.md'))
  assert.equal(readFileSync(join(state.worktree.wtDir, 'fixed.txt'), 'utf8'),
    'fixed by the fixer\n')
  assertSetUp(s)
}
tui(
  import.meta.url,
  'fix-cycle 1: a spec of fixes goes through the fixer to the accept',
  fixCycle
)
