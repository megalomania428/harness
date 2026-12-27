// The stand scenario executor-run 1 in the terminal TUI.
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { assertSetUp, launch, type Session, tui } from '../lib/harness.ts'
import { assignments, launchChecks, passed, rules } from './helpers.ts'
// executor-run 1 and 2: the launch of the executor to its checked report.
export async function executorRun (s: Session): Promise<void> {
  s.play(rules(''))
  await launch(s)
  await passed(s)
  const dir = s.dir()
  const found = assignments(dir)
  assert.equal(found.length, 1, 'one assignment of the executor')
  const data = launchChecks(s, readFileSync(join(dir, found[0]), 'utf8'))
  assert.ok(!existsSync(join(dir, 'diff-01-round.patch')), 'no round bundle')
  assert.equal(data.run.fullCheck, undefined, 'no full check in the report')
  assertSetUp(s)
}
tui(
  import.meta.url,
  'executor-run 1: the executor launched to its checked report',
  executorRun
)
