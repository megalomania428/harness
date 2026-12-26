import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  decisionProblems, needsFix, remarksText
} from '../src/stages/spec-review/decisions.ts'
import type {
  Remark, RemarkDb, RemarkDecision, RemarkStatus
} from '../src/stages/spec-review/remarks.ts'
function remark (id: string, status: RemarkStatus): Remark {
  return {
    id,
    author: 'worker',
    round: 1,
    raised: 'WARN',
    severity: 'WARN',
    text: 'повтор теряет данные',
    property: 'данные сохраняются',
    scope: 'любой повтор',
    status,
    history: [{ kind: 'raised', source: 'review-2-01-worker.md' }]
  }
}
function base (remarks: Remark[]): RemarkDb {
  return { files: [], remarks, criteria: [], deferred: [] }
}
function decision (id: string, kind: RemarkDecision['decision']): RemarkDecision {
  return kind === 'accept'
    ? { id, decision: kind, reason: 'причина', property: 'свойство', scope: 'область' }
    : { id, decision: kind, reason: 'причина' }
}
const DB = base([
  remark('a:1', 'open'), remark('a:2', 'accepted'), remark('a:3', 'done'),
  remark('a:4', 'rejected'), remark('a:5', 'disputed'), remark('a:6', 'addressed'),
  remark('a:7', 'settled')
])
void test('a final answer decides every open, accepted and disputed remark', () => {
  const partial = [decision('a:1', 'accept')]
  assert.deepEqual(decisionProblems(DB, partial, true),
    ['нет решения по a:2 (accepted)', 'нет решения по a:5 (disputed)'])
  assert.deepEqual(decisionProblems(DB, partial, false), [])
  assert.deepEqual(decisionProblems(DB, [], false), [])
  const full = [
    decision('a:1', 'reject'), decision('a:2', 'done'), decision('a:5', 'reject')
  ]
  assert.deepEqual(decisionProblems(DB, full, true), [])
})
void test('closed, unknown and repeated remarks and done before accept go back', () => {
  const decisions = [
    decision('a:6', 'accept'), decision('a:7', 'reject'), decision('x:1', 'reject'),
    decision('a:4', 'reject'), decision('a:4', 'accept'), decision('a:1', 'done'),
    decision('a:2', 'done'), decision('a:5', 'accept'), decision('a:3', 'reject')
  ]
  assert.deepEqual(decisionProblems(DB, decisions, false), [
    'a:6: замечание закрыто (addressed), решение не принимается',
    'a:7: замечание закрыто (settled), решение не принимается',
    'x:1: нет в базе замечаний',
    'a:4: решений несколько',
    'a:1: done – только для принятого замечания (accepted), статус open'
  ])
})
void test('a new version is due while an accept, a done or an accepted remark is left',
  () => {
    const settled = base([remark('b:1', 'rejected')])
    assert.equal(needsFix(settled, [decision('b:1', 'reject')]), false)
    assert.equal(needsFix(settled, [decision('b:1', 'accept')]), true)
    assert.equal(needsFix(settled, [decision('b:1', 'done')]), true)
    assert.equal(needsFix(DB, []), true)
  })
void test('the remarks file shows the open remarks with their history', () => {
  const decided = remark('c:1', 'rejected')
  decided.history.push(
    { kind: 'decision', source: 'architect-2-01', decision: decision('c:1', 'reject') },
    { kind: 'mark', source: 'review-2-02-lead.md', mark: 'DISPUTED', text: 'теряет' })
  const text = remarksText(base([remark('c:2', 'open'), decided,
    remark('c:3', 'addressed')]), 'Замечания раунда 02')
  assert.equal(text, '# Замечания раунда 02\n\n' +
    '- c:2 [WARN] (open, нужно решение) повтор теряет данные; свойство: данные ' +
    'сохраняются; область: любой повтор\n' +
    '- c:1 [WARN] (rejected) повтор теряет данные; свойство: данные сохраняются; ' +
    'область: любой повтор\n' +
    '  - решение reject (architect-2-01): причина\n' +
    '  - отметка DISPUTED (review-2-02-lead.md): теряет\n')
  assert.equal(remarksText(base([remark('c:3', 'settled')]), 'Замечания'),
    '# Замечания\n\nОткрытых замечаний нет.\n')
})
