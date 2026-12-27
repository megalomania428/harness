// cspell:ignore inquiry инспекция скаутов
// The stand scenario scouts 1 in the terminal TUI.
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ARCH_HEAD, answerQuestions, launch, type Session, tui } from '../lib/harness.ts'
import type { Rule } from '../lib/provider.ts'
import {
  SCOUTS, architect, assertExit, assertOneSpawn, holdReviewers, scoutCalls
} from './helpers.ts'
const scoutRules: Rule[] = [
  {
    id: 'arch-first',
    role: 'architect',
    has: ARCH_HEAD,
    kind: 'inspect',
    mode: 'all',
    questions: true,
    max: 1
  },
  {
    id: 'arch-fix',
    role: 'architect',
    has: 'не ссылается на отчёты',
    summary: 'all',
    kind: 'inspect',
    mode: 'main',
    new_topic: true,
    max: 1
  },
  {
    id: 'arch-partial',
    role: 'architect',
    has: 'Итог – инспекция',
    summary: 'one',
    kind: 'spec',
    max: 1
  },
  {
    id: 'arch-final',
    role: 'architect',
    has: 'Итог – инспекция',
    summary: 'all',
    kind: 'spec'
  },
  holdReviewers
]
// scouts 1 and 2: forms, two scouts, the refused summary, the compacted second round.
export async function scoutRounds (s: Session): Promise<void> {
  s.play(scoutRules)
  await launch(s)
  await answerQuestions(s)
  await assertExit(s)
  const dir = s.dir()
  for (const name of ['facts-01-worker.md', 'facts-01-lead.md', 'facts-01.md',
    'facts-03-worker.md', 'facts-03.md', 'inquiry-01.md', 'inquiry-03.md',
    'questions-01.md']) {
    assert.ok(existsSync(join(dir, name)), name)
  }
  assert.ok(!existsSync(join(dir, 'facts-03-lead.md')), 'main: only the first scout')
  const arch = architect(s)
  assert.equal(arch.length, 4, 'architect turns')
  assert.ok(arch[2].lastUser.includes('не ссылается на отчёты') &&
    arch[2].lastUser.includes('facts-01.md'), 'the return names the same summary')
  assert.ok(arch[1].lastUser.includes('Итог – инспекция') &&
    arch[1].lastUser.includes('facts-01-worker.md') &&
    arch[1].lastUser.includes('facts-01-lead.md'), 'the event names both reports')
  assert.ok(!arch[1].lastUser.includes('Набор скаутов неполный. '), 'a full set')
  assertOneSpawn(s, 'worker', 2)
  assertOneSpawn(s, 'lead', 1)
  const second = scoutCalls(s, 'worker')[1]
  assert.ok(second.lastUser.includes('facts-03-worker.md'), 'round 2 request')
  const ledger = s.ledger()
  assert.ok(ledger.includes('compact_context нет в профиле – без сжатия') ||
    second.lastUser.includes('compact_context'), 'compact instruction or the ledger line')
  assert.ok(ledger.includes('сессии сжимаются перед запросом'), 'the ledger names it')
  assert.ok(readFileSync(join(dir, 'facts-03.md'), 'utf8').includes('facts-03-worker.md'))
  assert.ok(s.file('decisions.md').includes('учесть всё'), 'free answer')
}
tui(
  import.meta.url,
  'scouts 1: two scouts, the refused summary, the second round',
  scoutRounds,
  SCOUTS
)
