import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Question } from '../src/core/questions.ts'
import type { StageContext } from '../src/core/stage.ts'
import {
  cycleState, ROUND_LIMIT, type CycleHost
} from '../src/stages/spec-review/cycle.ts'
import {
  allowed, askLimit, causeProblems, counted, exitHold, overLimit
} from '../src/stages/spec-review/limits.ts'
import { parseRemarks } from '../src/stages/spec-review/remarks-parse.ts'
import {
  addRemarks, emptyRemarkDb, recordDecisions, type Mark, type Remark, type RemarkDb,
  type RemarkDecision
} from '../src/stages/spec-review/remarks.ts'
function fake (events: string[], asked: Question[][] = []): StageContext {
  return {
    state: { runDir: '/run' },
    ledger: { event: async (text: string) => { events.push(text) } },
    ask: async (_title: string, questions: Question[]) => { asked.push(questions) }
  } as unknown as StageContext
}
// A remark of line K01 with an accept of each given architect turn.
function remark (id: string, turns: string[]): Remark {
  return {
    id,
    author: 'worker',
    round: 1,
    raised: 'WARN',
    severity: 'WARN',
    text: 'повтор теряет данные',
    property: 'данные сохраняются',
    scope: 'любой повтор',
    status: 'accepted',
    criterion: 1,
    history: [
      { kind: 'raised', source: 'review-2-01-worker.md' },
      ...turns.map((source) => ({
        kind: 'decision' as const,
        source,
        decision: { id, decision: 'accept' as const, reason: 'верно' },
        criterion: 1
      }))
    ]
  }
}
function accept (id: string, reason: string, property = 'K01'): RemarkDecision {
  return { id, decision: 'accept', reason, property, scope: 'любой повтор' }
}
void test('the third fix of a property has to name the common cause', () => {
  const db = {
    ...emptyRemarkDb(),
    remarks: [remark('a:1', ['architect-2-01']), remark('a:2', ['architect-2-02'])]
  }
  const third = [accept('b:1', 'исправить ещё раз')]
  assert.equal(causeProblems(db, third, 'architect-2-03').length, 1)
  const named = [accept('b:1', 'Общая причина: повтор не атомарен')]
  assert.deepEqual(causeProblems(db, named, 'architect-2-03'), [])
  // Only the whole form of the template names a cause.
  for (const reason of [
    'общая причина', 'Общая причина: .', 'Общая причина — гонка',
    'общая причина: ; локальная правка: исправлено',
    'Общая причина: гонка; локальная правка:',
    'Общая причина: гонка; локальная правка одна ветка',
    'Общая причина: гонка локальная правка: одна ветка',
    'Общая причина: локальная правка: одна ветка',
    'Общая причина: гонка; ещё; локальная правка: одна ветка',
    'Общая причина: гонка; локальная правка: одна; локальная правка: две',
    'Локальная правка: одна ветка; общая причина: гонка',
    'Исправлено. Общая причина: гонка'
  ]) {
    assert.equal(causeProblems(db, [accept('b:1', reason)], 'architect-2-03').length, 1,
      reason)
  }
  for (const reason of [
    'Общая причина: гонка; локальная правка: одна ветка',
    ' общая причина: повтор не атомарен '
  ]) {
    assert.deepEqual(causeProblems(db, [accept('b:1', reason)], 'architect-2-03'), [],
      reason)
  }
  const second = { ...db, remarks: db.remarks.slice(0, 1) }
  assert.deepEqual(causeProblems(second, third, 'architect-2-03'), [])
  // Two remarks of one turn are one fix, and marks are no fixes at all.
  const one = {
    ...db,
    remarks: [remark('a:1', ['architect-2-01']), remark('a:2', ['architect-2-01'])]
  }
  for (const source of ['recheck-2-01-01-worker.md', 'review-2-02-lead.md']) {
    const mark: Mark = 'NOT ADDRESSED'
    one.remarks[0].history.push({ kind: 'mark', source, mark, text: '' })
  }
  assert.deepEqual(causeProblems(one, third, 'architect-2-03'), [])
  assert.deepEqual(causeProblems(db, [accept('b:1', 'новое', 'другое')], 'x'), [])
})
// The base after the decisions of the given architect turns on three WARN remarks.
function decided (turns: Array<[string, RemarkDecision[]]>): RemarkDb {
  const lines = [1, 2, 3].map((n) =>
    `${String(n)}. [WARN] w${String(n)}; свойство: p${String(n)}; область: s${String(n)}`)
  const text = ['REVISE', ...lines].join('\n')
  const review = parseRemarks(text, { kind: 'review', prior: [] })
  const file = { file: 'review-2-01-worker.md', author: 'worker', round: 1 }
  let db = addRemarks(emptyRemarkDb(), file, review).db
  for (const [source, decisions] of turns) {
    const change = recordDecisions(db, decisions, source)
    assert.deepEqual(change.problems, [])
    db = change.db
  }
  return db
}
void test('a fix counts for the criteria.md line it joined when it was made', () => {
  const [a, b, c] = [1, 2, 3].map((n) => `review-2-01-worker.md:${String(n)}`)
  const rejected = decided([
    ['architect-2-01', [accept(a, 'верно', 'P1')]],
    ['architect-2-02', [accept(b, 'верно')]],
    ['architect-2-03', [{ id: a, decision: 'reject', reason: 'не воспроизводится' }]]
  ])
  // The fix of the first turn counts for K01 after the reject unlinked its remark.
  const third = [accept(c, 'исправить ещё раз')]
  assert.equal(causeProblems(rejected, third, 'architect-2-04').length, 1)
  const moved = decided([
    ['architect-2-01', [accept(a, 'верно', 'P1')]],
    ['architect-2-02', [{ id: a, decision: 'reject', reason: 'не воспроизводится' }]],
    ['architect-2-03', [accept(a, 'верно', 'P2')]]
  ])
  assert.equal(moved.remarks[0].criterion, 2)
  // Its accept for K01 is no fix of K02.
  const second = [accept(b, 'исправить', 'K02')]
  assert.deepEqual(causeProblems(moved, second, 'architect-2-04'), [])
})
void test('a done turn is no fix of its own', () => {
  const fixed = remark('a:1', ['architect-2-01'])
  fixed.history.push({
    kind: 'decision',
    source: 'architect-2-02',
    decision: { id: 'a:1', decision: 'done', reason: 'исправлено' }
  })
  const db = { ...emptyRemarkDb(), remarks: [fixed] }
  assert.deepEqual(causeProblems(db, [accept('b:1', 'исправить')], 'architect-2-03'), [])
})
void test('the exit waits for an amendment in the queue and after a stop', () => {
  assert.equal(exitHold([], false), undefined)
  assert.ok(exitHold(['уточнить повтор'], false)?.includes('уточнить повтор'))
  assert.ok(exitHold([], true)?.includes('остановлен поправкой'))
})
void test('the count of rounds without questions crosses the threshold both ways',
  async () => {
    const events: string[] = []
    const away = await counted(fake(events), '2', { threshold: 3, rounds: 2 }, 'add')
    assert.deepEqual(away, { threshold: 3, rounds: 3 })
    const back = await counted(fake(events), '2', away, 'reset')
    assert.equal(back.rounds, 0)
    assert.deepEqual(events, [
      'этап 2: пользователь считается ушедшим – 3 раунда без вопросов подряд',
      'этап 2: пользователь снова на месте'
    ])
  })
void test('the limit asks the human and the answer names the rounds', async () => {
  const host: CycleHost = {
    round: 20,
    spec: { path: '/run/spec-v05.md', sha256: 'a'.repeat(64) },
    base: {},
    db: emptyRemarkDb(),
    reviewers: [],
    cycle: { ...cycleState('/run/spec-v05.md'), steps: ROUND_LIMIT }
  }
  assert.equal(overLimit(host), true)
  assert.equal(overLimit({ ...host, cycle: { ...host.cycle, steps: 32 } }), false)
  const asked: Question[][] = []
  const held = await askLimit(fake([], asked), '2', host, 'decided')
  assert.equal(held.cycle.held, 'decided')
  assert.equal(held.cycle.asked, 'limit-2-33')
  assert.equal(asked[0][0].id, 'limit')
  assert.equal(allowed({ limit: { values: ['more'] } }), ROUND_LIMIT)
  assert.equal(allowed({ limit: { values: [], custom: ' 5 ' } }), 5)
  for (const custom of ['ещё 5 раундов', 'Не продолжать, до 15 января', '5.5', '-3']) {
    assert.equal(allowed({ limit: { values: ['more'], custom } }), 0, custom)
  }
  assert.equal(allowed({ limit: { values: ['stop'] } }), 0)
  assert.equal(allowed({}), 0)
})
