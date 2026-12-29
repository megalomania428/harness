// cspell:ignore ревьюерам
// The stand scenario consult 1 in the terminal TUI.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  CHECK_CONSULT_HEAD, CHECK_HEAD, FINAL_HEAD, FIXER_HEAD, launch, type Session, tui
} from '../lib/harness.ts'
import { assignments, FINAL_ROUND, rules, turn } from './helpers.ts'
const NAMES = ['worker', 'lead']
// The files of the approved spec with its attachments.
const SPEC = ['spec-v01.md', 'spec-v01-files/', 'spec-v01-replace.diff']
// The consultations by the number of the architect turn: on the run of the executor and,
// after the spec of fixes of turn 02, on the run of the fixer.
const CONSULTS: Readonly<Record<string, string[]>> = {
  '01': [...SPEC, 'diff-01.patch', 'report-executor-01.md', 'logs-executor-01'],
  '03': [...SPEC, 'fix-spec-01.md', 'diff-02.patch', 'report-fixer-01.md',
    'logs-fixer-01']
}
// consult 1: the architect consults the reviewers on the check of the executor run and
// of the fixer run, their arguments come back with its next turn, and it accepts.
export async function consultThenAccept (s: Session): Promise<void> {
  const check = { role: 'architect', has: CHECK_HEAD } as const
  s.play([
    { id: 'check-consult', ...check, kind: 'consult', max: 1 },
    { id: 'check-fix', ...check, kind: 'check', max: 1 },
    { id: 'fixed-consult', ...check, kind: 'consult', max: 1 },
    { id: 'accept', ...check, json: { result: 'accept' } },
    ...turn('fix', { role: 'fixer', has: FIXER_HEAD, dynamic: 'fixer' }),
    ...turn('consult',
      { role: 'reviewer', has: CHECK_CONSULT_HEAD, dynamic: 'consult' }),
    { id: 'final-hold', role: 'reviewer', has: FINAL_HEAD, hold: 'final' },
    ...rules('')
  ])
  await launch(s)
  await s.line(FINAL_ROUND, 420_000)
  const dir = s.dir()
  const checks = s.calls().filter((call) => call.role === 'architect' &&
    call.lastUser.includes(CHECK_HEAD))
  assert.equal(checks.length, 4, 'two consultations, the spec of fixes and the accept')
  const asked = assignments(dir, 'reviewer')
    .map((name) => readFileSync(join(dir, name), 'utf8'))
  assert.equal(asked.length, 4, 'one assignment of each reviewer by consultation')
  for (const [n, files] of Object.entries(CONSULTS)) {
    // The arguments come with the turn after the one that asked.
    const event = checks[Number(n)].lastUser
    assert.ok(event.includes(`Итог – консультация ${n} по consult-3-${n}.md`), n)
    assert.ok(event.includes('вопреки ревьюерам'), 'how to answer the arguments')
    assert.ok(!event.includes('в reason решения'), 'no decision on a remark on stage 3')
    for (const name of NAMES) {
      const path = join(dir, `consult-3-${n}-${name}.md`)
      assert.ok(readFileSync(path, 'utf8').includes(`Довод стенда ${name}`), path)
      assert.ok(event.includes(path), `the event names ${path}`)
    }
    const texts = asked.filter((text) => text.includes(join(dir, `consult-3-${n}.md`)))
    assert.equal(texts.length, 2, `both reviewers of the setup on turn ${n}`)
    for (const text of texts) {
      for (const file of files) {
        assert.ok(text.includes(`\`${join(dir, file)}\``), `turn ${n} has ${file}`)
      }
      assert.ok(!text.includes('{{'), 'no unfilled placeholder')
    }
  }
  const talks = s.calls().filter((call) => call.rule === 'consult-go')
  assert.equal(talks.length, 4, 'one turn of each reviewer by consultation')
  assert.ok(talks.every((call) => call.users > 1), 'in their sessions of stage 2')
}
tui(
  import.meta.url,
  'consult 1: two consultations of stage 3, before and after the fixes, the accept',
  consultThenAccept
)
