// cspell:ignore Регламент
// The stand scenario report-check 1 in the terminal TUI.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { assertSetUp, launch, type Session, tui } from '../lib/harness.ts'
import { assignments, launchChecks, passed, rules } from './helpers.ts'
// report-check 1 and 2: a report without logs goes back to the executor, the second
// turn writes the logs with the tree of the snapshot and passes.
export async function reportCheck (s: Session): Promise<void> {
  s.play(rules('no-log-first'))
  await launch(s)
  await passed(s)
  const dir = s.dir()
  const ledger = s.ledger()
  for (const line of ['отчёт исполнителя 01 не прошёл проверку (1 подряд)',
    'нет ни одного лога', 'возврат исполнителю 01',
    'отчёт исполнителя 01 прошёл проверку: статус DONE, ' +
    'полная проверка на итоговом снимке – ',
    '02-full-check.log']) {
    assert.ok(ledger.includes(line), `the ledger has "${line}"`)
  }
  assert.ok(!ledger.includes('ответ исполнителя 01 ждёт проверки отчёта'), 'no old line')
  const found = assignments(dir)
  assert.equal(found.length, 2, 'two assignments: the launch and the return')
  const back = readFileSync(join(dir, found[1]), 'utf8')
  assert.ok(back.startsWith('Регламент вернул ответ: отчёт противоречит артефактам.'))
  assert.ok(back.includes('нет ни одного лога'), 'the return lists the missing logs')
  const data = launchChecks(s, readFileSync(join(dir, found[0]), 'utf8'))
  assert.equal(data.run.fullCheck, join(dir, 'logs-executor-01', '02-full-check.log'))
  assert.equal(data.run.returns, 0)
  const full = readFileSync(join(dir, 'logs-executor-01', '02-full-check.log'), 'utf8')
    .split('\n')
  assert.equal(full[1], `tree=${data.run.snapshot}`, 'the log tree is the snapshot')
  assert.equal(full.at(-2), 'rc=0')
  assertSetUp(s)
}
tui(import.meta.url, 'report-check 1: a report without logs goes back', reportCheck)
