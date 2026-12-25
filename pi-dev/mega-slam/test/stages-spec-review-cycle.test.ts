// cspell:ignore воспроизводится reclosed
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { RequestSpec, StageContext } from '../src/core/stage.ts'
import {
  absorb, cycleState, fullRoundState, plan, quorum, startRecheck, verdictOf,
  type CycleConfig, type CycleHost
} from '../src/stages/spec-review/cycle.ts'
import {
  emptyRemarkDb, type Mark, type Remark, type RemarkDecision, type RemarkStatus,
  type Severity
} from '../src/stages/spec-review/remarks.ts'
const SPEC = '/run/spec-v02.md'
const WORKER = 'review-2-01-worker.md:1'
// A remark of worker's round 1 file with one decision of the architect, if any.
function remark (
  severity: Severity, status: RemarkStatus, decision?: Partial<RemarkDecision>
): Remark {
  const history: Remark['history'] = [{ kind: 'raised', source: 'review-2-01-worker.md' }]
  if (decision !== undefined) {
    history.push({
      kind: 'decision',
      source: 'architect-2-01',
      decision: { id: WORKER, decision: 'accept', reason: 'верно', ...decision }
    })
  }
  return {
    id: WORKER,
    author: 'worker',
    round: 1,
    raised: severity,
    severity,
    text: 'повтор теряет данные',
    property: 'данные сохраняются',
    scope: 'любой повтор',
    status,
    criterion: 1,
    history
  }
}
// Round 1 of worker with REVISE and lead with APPROVED.
function host (remarks: Remark[]): CycleHost {
  return {
    round: 1,
    spec: { path: SPEC, sha256: 'a'.repeat(64) },
    base: { spec_set: SPEC, inputs: '`/run/task.md`' },
    db: { ...emptyRemarkDb(), remarks },
    reviewers: [
      {
        model: 'fake/worker:medium',
        name: 'worker',
        review: '/run/review-2-01-worker.md',
        state: 'done',
        verdict: 'REVISE'
      },
      {
        model: 'fake/lead:high',
        name: 'lead',
        review: '/run/review-2-01-lead.md',
        state: 'done',
        verdict: 'APPROVED'
      }
    ],
    cycle: cycleState('/run/spec-v01.md')
  }
}
void test('a fixed WARN goes to its author and to deferred.md', () => {
  const next = plan(host([remark('WARN', 'accepted', {})]), 'decided', 0, [])
  assert.equal(next.step.kind, 'recheck')
  assert.deepEqual(next.deferred, [WORKER])
})
void test('a fixed CRIT or a rewritten mechanism takes a full round', () => {
  const crit = plan(host([remark('CRIT', 'accepted', {})]), 'decided', 0, [])
  assert.equal(crit.step.kind, 'full')
  assert.deepEqual(crit.deferred, [])
  const taken = absorb(host([remark('WARN', 'accepted', { rewritten: true })]), 'decided')
  assert.equal(plan(taken.host, 'decided', 0, taken.unchecked).step.kind, 'full')
})
void test('a disputable decision and a DISPUTED mark go to a consultation', () => {
  const decided = absorb(host([
    remark('WARN', 'rejected', { decision: 'reject', disputable: true })
  ]), 'decided')
  assert.equal(plan(decided.host, 'decided', 0, []).step.kind, 'consult')
  assert.equal(decided.host.cycle.disputes[0].author, undefined)
  const marked = remark('WARN', 'disputed', { decision: 'reject' })
  marked.history.push({
    kind: 'mark',
    source: 'review-2-02-worker.md',
    mark: 'DISPUTED',
    text: 'воспроизводится'
  })
  const collected = absorb(host([marked]), 'collected')
  assert.equal(plan(collected.host, 'collected', 0, []).step.kind, 'consult')
  assert.equal(collected.host.cycle.disputes[0].author, 'worker')
})
void test('REVISE counts as APPROVED once its CRIT and WARN are closed', () => {
  const rejected = host([remark('WARN', 'rejected', { decision: 'reject' })])
  assert.equal(verdictOf(rejected.db, 'review-2-01-worker.md', 'REVISE'), 'APPROVED')
  assert.equal(plan(rejected, 'decided', 0, []).step.kind, 'exit')
  const crit = host([remark('CRIT', 'rejected', { decision: 'reject' })])
  assert.equal(verdictOf(crit.db, 'review-2-01-worker.md', 'REVISE'), 'REVISE')
  assert.equal(quorum(crit).ok, false)
  assert.equal(plan(crit, 'decided', 0, []).step.kind, 'recheck')
})
void test('a lowered CRIT waits for its author', () => {
  const rejected = remark('CRIT', 'rejected', { decision: 'reject', severity: 'WARN' })
  rejected.severity = 'WARN'
  assert.equal(quorum(host([rejected])).ok, false)
  assert.equal(plan(host([rejected]), 'decided', 0, []).step.kind, 'recheck')
  const accepted = remark('CRIT', 'accepted', { severity: 'INFO' })
  accepted.severity = 'INFO'
  const taken = absorb(host([accepted]), 'decided')
  assert.equal(taken.host.db.remarks[0].status, 'accepted')
  assert.equal(plan(taken.host, 'decided', 0, taken.unchecked).step.kind, 'recheck')
})
const CONFIG: CycleConfig = {
  stageNo: '2',
  role: 'reviewer',
  prefix: 'spec-review',
  recheck: { stage: 'spec-review', name: 'reviewer-recheck' },
  recheckData: ['spec_set']
}
function fakeContext (sent: RequestSpec[]): StageContext {
  return {
    state: { runDir: '/run' },
    ledger: { event: async () => {} },
    request: async (spec: RequestSpec) => { sent.push(spec) }
  } as unknown as StageContext
}
void test('an author that failed goes without the recheck', async () => {
  const sent: RequestSpec[] = []
  const ctx = fakeContext(sent)
  const failed = host([remark('WARN', 'accepted', {})])
  failed.reviewers[0].state = 'failed'
  await startRecheck(ctx, failed, failed.db.remarks, '/run/spec-v02-changes.diff', CONFIG)
  assert.deepEqual(sent.map((spec) => spec.model), ['fake/lead:high'])
  const gone = host([remark('WARN', 'accepted', {})])
  gone.cycle.gone = ['worker']
  await startRecheck(ctx, gone, gone.db.remarks, '/run/spec-v02-changes.diff', CONFIG)
  assert.deepEqual(sent.map((spec) => spec.model), ['fake/lead:high', 'fake/lead:high'])
})
void test('a reviewer gets one recheck at a time', async () => {
  const sent: RequestSpec[] = []
  const own = { ...remark('WARN', 'accepted', {}), id: 'review-2-01-lead.md:1' }
  const failed = host([remark('WARN', 'accepted', {}), { ...own, author: 'lead' }])
  failed.reviewers[0].state = 'failed'
  const result = await startRecheck(fakeContext(sent), failed, failed.db.remarks,
    '/run/spec-v02-changes.diff', CONFIG)
  assert.deepEqual(sent.map((spec) => spec.model), ['fake/lead:high'])
  assert.equal(result.host.cycle.batch?.members.length, 1)
  assert.deepEqual(result.host.cycle.batch?.members[0].ids, [WORKER, own.id])
})
void test('a rejected CRIT waits for its author past a full round', () => {
  for (const [source, status, step] of [
    ['review-2-02-lead.md', 'rejected', 'recheck'],
    ['review-2-02-worker.md', 'settled', 'exit']
  ] as const) {
    const rejected = remark('CRIT', 'settled', { decision: 'reject' })
    rejected.history.push({ kind: 'mark', source, mark: 'ACCEPTED_REJECTION', text: '' })
    const taken = absorb(host([rejected]), 'collected')
    assert.equal(taken.host.db.remarks[0].status, status)
    assert.equal(plan(taken.host, 'collected', 0, []).step.kind, step)
    // A later step without marks keeps what the author took.
    const later = absorb(taken.host, 'decided')
    assert.equal(later.host.db.remarks[0].status, status)
  }
})
// A mark of the given file and kind added to the history of the remark.
function marked (item: Remark, source: string, mark: Mark): Remark {
  item.history.push({ kind: 'mark', source, mark, text: '' })
  return item
}
void test('a lowered CRIT closes when its author takes the fix', () => {
  for (const [marks, status, step] of [
    [[['recheck-2-01-01-worker.md', 'ADDRESSED']], 'addressed', 'exit'],
    [[['review-2-02-worker.md', 'ADDRESSED']], 'addressed', 'exit'],
    [[['review-2-02-lead.md', 'ADDRESSED']], 'done', 'recheck'],
    [[['review-2-02-worker.md', 'ADDRESSED'], ['review-2-02-lead.md', 'NOT ADDRESSED']],
      'accepted', 'architect']
  ] as const) {
    const lowered = remark('CRIT', 'accepted', { severity: 'WARN' })
    lowered.severity = 'WARN'
    for (const [source, mark] of marks) marked(lowered, source, mark)
    const taken = absorb(host([lowered]), 'collected')
    assert.equal(taken.host.db.remarks[0].status, status)
    assert.equal(plan(taken.host, 'collected', 0, []).step.kind, step)
  }
})
void test('what the author of a rejected CRIT took outlasts later full rounds', () => {
  const rejected = marked(remark('CRIT', 'settled', { decision: 'reject' }),
    'recheck-2-01-01-worker.md', 'ACCEPTED_REJECTION')
  const first = absorb(host([rejected]), 'collected')
  marked(first.host.db.remarks[0], 'review-2-02-lead.md', 'ACCEPTED_REJECTION')
  const second = absorb(first.host, 'collected')
  assert.equal(second.host.db.remarks[0].status, 'settled')
  assert.equal(plan(second.host, 'collected', 0, []).step.kind, 'exit')
  // A new decision waits for the author again.
  const again = second.host.db.remarks[0]
  again.history.push({
    kind: 'decision',
    source: 'architect-2-02',
    decision: { id: WORKER, decision: 'reject', reason: 'снова' }
  })
  marked(again, 'review-2-03-lead.md', 'ACCEPTED_REJECTION')
  const third = absorb(second.host, 'collected')
  assert.equal(third.host.db.remarks[0].status, 'rejected')
})
void test('a reviewer whose name ends with the author name is not the author', () => {
  const rejected = marked(remark('CRIT', 'settled', { decision: 'reject' }),
    'review-2-02-co-worker.md', 'ACCEPTED_REJECTION')
  const taken = absorb(host([rejected]), 'collected')
  assert.equal(taken.host.db.remarks[0].status, 'rejected')
  assert.equal(plan(taken.host, 'collected', 0, []).step.kind, 'recheck')
})
void test('a lowered CRIT marked done waits for its author too', () => {
  for (const [source, status, step] of [
    ['review-2-02-lead.md', 'done', 'recheck'],
    ['recheck-2-01-01-worker.md', 'addressed', 'exit']
  ] as const) {
    const done = marked(remark('CRIT', 'addressed', { decision: 'done' }), source,
      'ADDRESSED')
    done.severity = 'WARN'
    const taken = absorb(host([done]), 'collected')
    assert.equal(taken.host.db.remarks[0].status, status)
    assert.equal(plan(taken.host, 'collected', 0, []).step.kind, step)
  }
})
void test('a full round marks a remark changed since the previous one', () => {
  for (const reclosed of [false, true]) {
    const kept = marked(remark('WARN', 'addressed', {}), 'recheck-2-01-01-worker.md',
      'ADDRESSED')
    const moved = { ...structuredClone(kept), id: 'review-2-01-worker.md:2' }
    const before = host([kept, moved])
    before.cycle = fullRoundState(before, '/run/spec-v02-changes.diff')
    marked(moved, 'review-2-02-lead.md', 'NOT ADDRESSED').status = 'accepted'
    if (reclosed) {
      marked(moved, 'recheck-2-02-01-worker.md', 'ADDRESSED').status = 'addressed'
    }
    const next = fullRoundState(before, '/run/spec-v03-changes.diff')
    assert.deepEqual(next.prior, [moved.id])
  }
})
void test('a CRIT lowered to INFO holds the quorum until its author takes it', () => {
  const info = remark('CRIT', 'accepted', { severity: 'INFO' })
  info.severity = 'INFO'
  const held = host([info])
  assert.equal(verdictOf(held.db, 'review-2-01-worker.md', 'REVISE'), 'REVISE')
  assert.equal(quorum(held).ok, false)
  assert.deepEqual(quorum(held).open, [WORKER])
})
void test('an INFO closed before a consultation still goes to deferred.md', () => {
  const disputed = host([remark('INFO', 'addressed', {})])
  disputed.cycle.disputes = [{ id: WORKER, key: `${WORKER}#1`, question: 'спор' }]
  const next = plan(disputed, 'decided', 0, [WORKER])
  assert.equal(next.step.kind, 'consult')
  assert.deepEqual(next.deferred, [WORKER])
})
void test('a recheck takes the fields its stage names', async () => {
  const sent: RequestSpec[] = []
  const config: CycleConfig = {
    ...CONFIG,
    recheck: { stage: 'execution', name: 'reviewer-final-recheck' },
    recheckData: ['reports']
  }
  const final = host([remark('WARN', 'accepted', {})])
  final.base = { ...final.base, reports: '`/run/report-executor-01.md`' }
  await startRecheck(fakeContext(sent), final, final.db.remarks,
    '/run/diff-02-round.patch', config)
  assert.deepEqual(Object.keys(sent[0].data).sort(),
    ['changes_path', 'recheck_path', 'remarks', 'reports', 'review_path'])
  assert.equal(sent[0].data.reports, '`/run/report-executor-01.md`')
})
void test('an earlier remark comes with its property and scope', async () => {
  const sent: RequestSpec[] = []
  const fixed = host([remark('WARN', 'accepted', {})])
  await startRecheck(fakeContext(sent), fixed, fixed.db.remarks,
    '/run/spec-v02-changes.diff', CONFIG)
  const line = 'повтор теряет данные; свойство: данные сохраняются; область: любой повтор'
  assert.ok(sent[0].data.remarks.includes(line))
  const repeat = fullRoundState(fixed, '/run/spec-v02-changes.diff').repeat
  assert.ok(repeat?.remarks.includes(line))
})
