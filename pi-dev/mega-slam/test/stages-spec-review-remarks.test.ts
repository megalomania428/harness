import assert from 'node:assert/strict'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { parseRemarks } from '../src/stages/spec-review/remarks-parse.ts'
import {
  addRemarks, deferFixes, emptyRemarkDb, recordDecisions, writeRemarkFiles,
  type RemarkChange, type RemarkDb, type RemarkDecision
} from '../src/stages/spec-review/remarks.ts'
const LUNA = { file: 'review-2-01-gpt-6-luna.md', author: 'gpt-6-luna', round: 1 }
const REVIEW = parseRemarks([
  'REVISE',
  '1. [CRIT] a; свойство: p1; область: s1',
  '2. [WARN] b; свойство: p2; область: s2',
  '3. [INFO] c; свойство: p3; область: s3'
].join('\n'), { kind: 'review', prior: [] })
function id (n: number): string {
  return `${LUNA.file}:${n}`
}
function applied (change: RemarkChange): RemarkDb {
  assert.deepEqual(change.problems, [])
  return change.db
}
async function runDir (): Promise<string> {
  return await mkdtemp(join(tmpdir(), 'mega-slam-remarks-'))
}
void test('remarks go through decisions, marks and deferrals to the files', async () => {
  const dir = await runDir()
  let db = applied(addRemarks(emptyRemarkDb(), LUNA, REVIEW))
  db = applied(recordDecisions(db, [
    { id: id(1), decision: 'accept', reason: 'верно', property: 'P1', scope: 'S1' },
    {
      id: id(2),
      decision: 'accept',
      reason: 'повтор',
      property: 'K01',
      scope: 'S1',
      severity: 'INFO'
    },
    { id: id(3), decision: 'reject', reason: 'не реалистично' }
  ], 'architect-remarks-01'))
  const states = db.remarks.map((item) => [item.status, item.severity, item.criterion])
  assert.deepEqual(states, [
    ['accepted', 'CRIT', 1], ['accepted', 'INFO', 1], ['rejected', 'INFO', undefined]
  ])
  const recheck = parseRemarks(
    `${id(1)} ADDRESSED\n${id(2)} NOT ADDRESSED – снова\n${id(3)} ACCEPTED_REJECTION`,
    { kind: 'recheck', prior: db.remarks })
  const source = { file: 'recheck-2-01-01-gpt-6-luna.md', author: 'gpt-6-luna', round: 1 }
  db = applied(addRemarks(db, source, recheck))
  const statuses = db.remarks.map((item) => item.status)
  assert.deepEqual(statuses, ['addressed', 'accepted', 'settled'])
  // A full round marks closed remarks again by their last decision.
  const repeat = parseRemarks([
    'REVISE',
    `${id(1)} NOT ADDRESSED – сломалось снова`,
    `${id(2)} ADDRESSED`,
    `${id(3)} DISPUTED – сценарий реален`,
    '1. [WARN] новое; свойство: p4; область: s4'
  ].join('\n'), { kind: 'review', prior: db.remarks })
  const round = { file: 'review-2-02-gpt-6-luna.md', author: 'gpt-6-luna', round: 2 }
  db = applied(addRemarks(db, round, repeat))
  const marked = db.remarks.map((item) => item.status)
  assert.deepEqual(marked, ['accepted', 'addressed', 'disputed', 'open'])
  db = applied(deferFixes(db, 'spec-v02', [id(1), id(2)]))
  assert.deepEqual(JSON.parse(JSON.stringify(db)), db)
  await writeRemarkFiles(dir, db)
  assert.equal(await readFile(join(dir, 'criteria.md'), 'utf8'),
    `K01. P1; S1; ${id(1)}, ${id(2)}\n`)
  assert.equal(await readFile(join(dir, 'deferred.md'), 'utf8'),
    `- spec-v02: K01 (${id(1)}, ${id(2)})\n`)
})
void test('the same file a second time adds no remarks and no notes', () => {
  const first = addRemarks(emptyRemarkDb(), LUNA, REVIEW)
  const again = addRemarks(first.db, LUNA, REVIEW)
  assert.equal(again.db, first.db)
  assert.deepEqual(again.notes, [])
})
void test('a blocked file leaves the base for the review under the same name', () => {
  const blocked = parseRemarks('BLOCKED\nнет доступа', { kind: 'review', prior: [] })
  const db = emptyRemarkDb()
  const first = addRemarks(db, LUNA, blocked)
  assert.equal(first.db, db)
  assert.deepEqual(first.notes, [`BLOCKED ${LUNA.author}, раунд 01: нет доступа`])
  assert.equal(applied(addRemarks(first.db, LUNA, REVIEW)).remarks.length, 3)
})
void test('decisions with an unknown id or K leave the base as it was', () => {
  const db = applied(addRemarks(emptyRemarkDb(), LUNA, REVIEW))
  const change = recordDecisions(db, [
    { id: id(1), decision: 'accept', reason: 'r', property: 'K07', scope: 's' },
    { id: id(9), decision: 'done', reason: 'r' }
  ], 'architect')
  assert.equal(change.db, db)
  assert.equal(change.problems.length, 2)
  assert.deepEqual(change.notes, [])
  assert.equal(db.remarks[0].status, 'open')
  assert.equal(deferFixes(db, 'spec-v02', [id(1)]).problems.length, 1)
})
void test('a remark linked to one K line cannot move to another', () => {
  let db = applied(addRemarks(emptyRemarkDb(), LUNA, REVIEW))
  db = applied(recordDecisions(db, [
    { id: id(1), decision: 'accept', reason: 'r', property: 'P1', scope: 'S1' },
    { id: id(3), decision: 'accept', reason: 'r', property: 'P2', scope: 'S2' }
  ], 'architect-01'))
  const change = recordDecisions(db, [
    { id: id(1), decision: 'accept', reason: 'r', property: 'K02', scope: 'S2' }
  ], 'architect-02')
  assert.equal(change.db, db)
  assert.equal(change.problems.length, 1)
})
void test('a rejected remark leaves criteria.md and deferred.md', async () => {
  const dir = await runDir()
  let db = applied(addRemarks(emptyRemarkDb(), LUNA, REVIEW))
  db = applied(recordDecisions(db, [
    { id: id(1), decision: 'accept', reason: 'r', property: 'P1', scope: 'S1' },
    { id: id(2), decision: 'accept', reason: 'r', property: 'K01', scope: 'S1' },
    { id: id(3), decision: 'accept', reason: 'r', property: 'P3', scope: 'S3' }
  ], 'architect-01'))
  db = applied(deferFixes(db, 'spec-v02', [id(1), id(2)]))
  db = applied(deferFixes(db, 'spec-v03', [id(1)]))
  const change = recordDecisions(db, [
    { id: id(1), decision: 'reject', reason: 'r' },
    { id: id(3), decision: 'reject', reason: 'r' }
  ], 'architect-02')
  db = applied(change)
  assert.ok(change.notes[1].includes('снято из K02'))
  assert.equal(deferFixes(db, 'spec-v02', [id(1)]).problems.length, 1)
  // K02 lost its last source, so a new property does not take its number.
  db = applied(recordDecisions(db, [
    { id: id(3), decision: 'accept', reason: 'r', property: 'P4', scope: 'S4' }
  ], 'architect-03'))
  assert.equal(db.remarks[2].criterion, 3)
  assert.equal(recordDecisions(db, [
    { id: id(1), decision: 'accept', reason: 'r', property: 'K02', scope: 'S2' }
  ], 'architect-04').problems.length, 1)
  await writeRemarkFiles(dir, db)
  assert.equal(await readFile(join(dir, 'criteria.md'), 'utf8'),
    `K01. P1; S1; ${id(2)}\nK03. P4; S4; ${id(3)}\n`)
  assert.equal(await readFile(join(dir, 'deferred.md'), 'utf8'),
    `- spec-v02: K01 (${id(2)})\n`)
})
void test('ADDRESSED on a lowered CRIT takes the lowering, not the fix', () => {
  // The prior list holds the remarks that owe a mark, as the assignment names them.
  const mark = (db: RemarkDb, kind: 'review' | 'recheck', round: number): RemarkDb => {
    const prior = db.remarks.filter((item) => item.id === id(1))
    const text = kind === 'review'
      ? `APPROVED\n${id(1)} ADDRESSED\nпроверено понижение`
      : `${id(1)} ADDRESSED`
    const file = `${kind}-2-0${round}-gpt-6-luna.md`
    const source = { file, author: 'gpt-6-luna', round }
    return applied(addRemarks(db, source, parseRemarks(text, { kind, prior })))
  }
  for (const severity of ['WARN', 'INFO'] as const) {
    for (const kind of ['review', 'recheck'] as const) {
      let db = applied(addRemarks(emptyRemarkDb(), LUNA, REVIEW))
      const lowered: RemarkDecision = {
        id: id(1),
        decision: 'accept',
        reason: 'r',
        property: 'P1',
        scope: 'S1',
        severity
      }
      db = applied(recordDecisions(db, [lowered], 'architect-01'))
      db = mark(db, kind, 2)
      assert.equal(db.remarks[0].status, 'accepted', `${kind} ${severity}`)
      const done: RemarkDecision = { id: id(1), decision: 'done', reason: 'r' }
      db = applied(recordDecisions(db, [done], 'architect-02'))
      db = mark(db, kind, 3)
      assert.equal(db.remarks[0].status, 'addressed', `${kind} ${severity}`)
    }
  }
})
void test('a rejection takes the remark out of deferred.md for good', async () => {
  const dir = await runDir()
  let db = applied(addRemarks(emptyRemarkDb(), LUNA, REVIEW))
  db = applied(recordDecisions(db, [
    { id: id(1), decision: 'accept', reason: 'r', property: 'P1', scope: 'S1' },
    { id: id(2), decision: 'accept', reason: 'r', property: 'P2\n  далее', scope: 'S2' }
  ], 'architect-01'))
  db = applied(deferFixes(db, 'spec-v02', [id(1)]))
  const change = recordDecisions(db, [
    { id: id(1), decision: 'reject', reason: 'r', property: 'K02' }
  ], 'architect-02')
  db = applied(change)
  assert.ok(change.notes[0].includes('criteria: K02 вне области'))
  db = applied(recordDecisions(db, [
    { id: id(1), decision: 'accept', reason: 'r', property: 'K02', scope: 'S2' }
  ], 'architect-03'))
  await writeRemarkFiles(dir, db)
  assert.equal(await readFile(join(dir, 'criteria.md'), 'utf8'),
    `K02. P2 далее; S2; ${id(2)}, ${id(1)}\n`)
  assert.equal(await readFile(join(dir, 'deferred.md'), 'utf8'), '')
})
