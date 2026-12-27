// cspell:ignore relim ревью спеки
// The stand scenario limits 1 in the terminal TUI.
import assert from 'node:assert/strict'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { launch, type Session, tui } from '../lib/harness.ts'
import {
  A, B, approvedChecks, relimRules, remarkTurns, starts, status
} from './helpers.ts'
// limits 1 and 2: DISPUTED, the consultation, the confirmed rejection, the exit.
export async function disputed (s: Session): Promise<void> {
  s.play(relimRules('s1'))
  await launch(s)
  await s.held('exec', 300_000)
  const dir = s.dir()
  const out = approvedChecks(s, join(dir, 'spec-v02.md'))
  const files = readdirSync(dir)
  const expected = [`consult-2-01-${B}.md`, `review-2-02-${A}.md`, `review-2-02-${B}.md`,
    'remarks-2-01.md', 'remarks-2-02.md']
  for (const name of expected) {
    assert.ok(files.includes(name), `${name} exists`)
  }
  assert.ok(!files.some((name) => name.startsWith('consult-2-02-')), 'one consultation')
  assert.ok(!files.some((name) => name.startsWith(`consult-2-01-${A}`)), 'not the author')
  assert.equal(status(out.db.remarks, `review-2-01-${A}.md:1`), 'settled')
  const ledger = s.ledger()
  const lines = ['консультация 01 по', 'отклонение подтверждено после консультации',
    'цикл ревью пройден']
  for (const line of lines) {
    assert.ok(ledger.includes(line), `the ledger has "${line}"`)
  }
  const consults = starts(s, 'reviewer')
    .filter((call) => call.lastUser.includes('Консультация по ревью спеки'))
  assert.equal(consults.length, 1, 'one consult request')
  assert.equal(consults[0].model, B, 'the other reviewer is consulted')
  assert.equal(consults[0].users, 3, 'the consultation resumes the session of B')
  assert.equal(starts(s, 'reviewer', A).filter((call) => call.users === 1).length, 1)
  assert.equal(starts(s, 'reviewer', B).filter((call) => call.users === 1).length, 1)
  assert.ok(starts(s, 'reviewer', A).some((call) => call.users === 2), 'A in round 2')
  const turns = remarkTurns(s)
  assert.equal(turns.length, 2, 'two turns of the architect on the remarks')
  assert.ok(turns[1].at > consults[0].at, 'the second turn comes after the consultation')
  assert.ok(turns[1].lastUser.includes('Итог – консультация 01'), 'the event of it')
}
tui(import.meta.url, 'limits 1: DISPUTED, the consultation, the exit', disputed)
