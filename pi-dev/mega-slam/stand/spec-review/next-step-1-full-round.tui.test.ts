// cspell:ignore перепроверка ревью
// The stand scenario next-step 1 in the terminal TUI.
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { assertSetUp, type Session, tui } from '../lib/harness.ts'
import {
  A, B, cycleRules, remarkTurns, sha256Of, starts, status, toExit
} from './helpers.ts'
// next-step 1 and 2: a full round, the recheck by the author and the exit of stage 2.
export async function fullRound (s: Session): Promise<void> {
  s.play(cycleRules('cycle'))
  const out = await toExit(s)
  const dir = s.dir()
  const spec = join(dir, 'spec-v03.md')
  assert.equal(out.path, spec)
  assert.equal(out.sha256, sha256Of(spec))
  assert.equal(status(out.db.remarks, `review-2-01-${A}.md:1`), 'addressed')
  assert.equal(status(out.db.remarks, `review-2-01-${B}.md:1`), 'settled')
  assert.equal(status(out.db.remarks, `review-2-02-${A}.md:1`), 'addressed')
  const files = readdirSync(dir)
  const expected = [`review-2-02-${A}.md`, `review-2-02-${B}.md`,
    `recheck-2-02-01-${A}.md`, 'deferred.md']
  for (const name of expected) {
    assert.ok(files.includes(name), `${name} exists`)
  }
  assert.ok(readFileSync(join(dir, 'deferred.md'), 'utf8').includes('spec-v03.md'))
  assert.ok(!files.some((name) => name.startsWith('plan-reviewer-2-02-')), 'no plan')
  const recheckB = (name: string): boolean =>
    name.startsWith('recheck-') && name.endsWith(`-${B}.md`)
  assert.ok(!files.some(recheckB), `no recheck of ${B}`)
  const ledger = s.ledger()
  for (const line of ['полный раунд', `перепроверка recheck-2-02-01-${A}.md`,
    'цикл ревью пройден – 2 из 2']) {
    assert.ok(ledger.includes(line), `the ledger has "${line}"`)
  }
  assert.equal(starts(s, 'reviewer', A).filter((call) => call.users === 1).length, 1)
  assert.equal(starts(s, 'reviewer', B).filter((call) => call.users === 1).length, 1)
  assert.equal(remarkTurns(s).length, 2, 'two turns of the architect on the remarks')
  assert.equal(starts(s, 'architect').filter((call) => call.users === 1).length, 1,
    'one session of the architect')
  const architects = Object.keys(s.now().agents)
    .filter((key) => key.startsWith('architect/'))
  assert.equal(architects.length, 1, 'one agent of the architect')
  assertSetUp(s)
}
tui(import.meta.url, 'next-step 1: a full round, a recheck, the exit', fullRound)
