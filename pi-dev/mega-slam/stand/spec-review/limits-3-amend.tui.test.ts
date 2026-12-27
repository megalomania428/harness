// cspell:ignore relim спеки
// The stand scenario limits 3 in the terminal TUI.
import assert from 'node:assert/strict'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { AMEND_HEAD, launch, type Session, tui } from '../lib/harness.ts'
import {
  A, B, approvedChecks, executorRequest, relimRules, remarkTurns, type ReviewData,
  reviewResult
} from './helpers.ts'
// The amendment of the task by the dialogs of /mega-slam amend, in the TUI by the keys.
async function amend (s: Session, text: string): Promise<void> {
  await s.send('/mega-slam amend')
  if (s.mode !== 'tui') {
    await s.answer((dialog) => dialog.title === 'Поправка прогона',
      'Новая редакция задания')
    await s.answer((dialog) => dialog.title.startsWith('Новая редакция задания'), text)
    return
  }
  await s.waitScreen('the amend form', (screen) =>
    screen.includes('Поправка прогона') && screen.includes('Новая редакция задания'))
  await s.press('Down')
  s.keys('Enter')
  await s.waitScreen('the amend input', (screen) =>
    screen.includes('Новая редакция задания или путь'))
  await s.type(text)
  s.keys('Enter')
}
// limits 3 and 4: an amendment in round 1, the exit waits on approved, a full round on
// v02, the exit with its SHA256.
export async function amendRound (s: Session): Promise<void> {
  const amendRule = {
    role: 'architect', has: AMEND_HEAD, dynamic: 'relim-amend'
  } as const
  const rules = relimRules('s2', [
    { id: 'amend-go', phase: 'start', hold: 'amend', ...amendRule },
    { id: 'amend-done', phase: 'after', ...amendRule }
  ])
  // The first round of the reviewers waits for the amendment.
  s.play(rules.map((rule) => rule.id === 'rev-go' ? { ...rule, hold: 'rev' } : rule))
  await launch(s)
  await s.until('both reviewers held in round 1', () =>
    s.holds().filter((hold) => hold.hold === 'rev').length >= 2, 300_000)
  await amend(s, 'Добавить требование стенда: ответ на поправку – новая версия спеки')
  await s.held('amend', 120_000)
  assert.equal(s.now().amends.length, 1, 'the amendment is in the queue of the core')
  s.release('rev')
  const held = await s.until('the stage standing on approved', () => {
    const stage = s.state()?.stage
    const data = stage?.id === 'spec-review' ? stage.data as ReviewData : undefined
    return data?.step === 'approved' ? data : undefined
  }, 240_000)
  assert.ok(held.spec.path.endsWith('spec-v01.md'))
  assert.ok(s.ledger().includes('выход ждёт поправку'), 'the exit waits')
  assert.equal(executorRequest(s), undefined, 'no executor request while the exit waits')
  assert.equal(reviewResult(s), undefined, 'no result of the stage yet')
  s.release('amend')
  await s.held('exec', 300_000)
  const dir = s.dir()
  approvedChecks(s, join(dir, 'spec-v02.md'))
  const ledger = s.ledger()
  assert.ok(/одобрение spec-v01\.md [0-9a-f]{64} снято/.test(ledger), 'v01 is dropped')
  assert.ok(ledger.includes('версия спеки по поправке'), 'the version of the amendment')
  const files = readdirSync(dir)
  for (const name of [`review-2-02-${A}.md`, `review-2-02-${B}.md`]) {
    assert.ok(files.includes(name), `${name} exists: a full round on v02`)
  }
  assert.equal(remarkTurns(s).length, 0, 'no regular turn of the architect')
  const amendHold = s.holds().find((hold) => hold.hold === 'amend')
  assert.ok((executorRequest(s)?.at ?? 0) >= (amendHold?.at ?? Infinity),
    'the executor starts after the amendment')
}
tui(import.meta.url, 'limits 3: an amendment in round 1, the exit on v02', amendRound)
