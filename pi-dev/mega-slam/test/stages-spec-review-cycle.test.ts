// cspell:ignore воспроизводится reclosed
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { RequestSpec, StageContext } from '../src/core/stage.ts'
import {
  absorb, consultOver, cycleState, fullRoundState, plan, quorum, startRecheck,
  verdictOf, type CycleConfig, type CycleHost
} from '../src/stages/spec-review/cycle.ts'
import { decisionProblems, needsFix } from '../src/stages/spec-review/decisions.ts'
import {
  deferFixes, emptyRemarkDb, type Mark, type Remark, type RemarkDecision,
  type RemarkStatus, type Severity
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
  // The latest check saw the version, so no full round is due.
  rejected.cycle.checked = SPEC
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
// A decision of the given kind by a later turn of the architect.
function decided (
  item: Remark, kind: RemarkDecision['decision'], status: RemarkStatus
): void {
  item.history.push({
    kind: 'decision',
    source: 'architect-2-02',
    decision: { id: WORKER, decision: kind, reason: 'доводы рассмотрены' }
  })
  item.status = status
}
void test('a rejection after the consultation of a DISPUTED closes the remark', () => {
  const disputed = marked(remark('CRIT', 'disputed', { decision: 'reject' }),
    'recheck-2-01-01-worker.md', 'DISPUTED')
  const consulted = host([disputed])
  consulted.cycle.consulted = { [WORKER]: disputed.history.length }
  consulted.cycle.seen = { [WORKER]: disputed.history.length }
  decided(disputed, 'reject', 'rejected')
  const taken = absorb(consulted, 'decided')
  assert.equal(taken.host.db.remarks[0].status, 'settled')
  assert.deepEqual(taken.host.cycle.confirmed, [WORKER])
  assert.deepEqual(taken.host.cycle.consulted, {})
  assert.equal(taken.host.cycle.disputes.length, 0)
  assert.ok(taken.notes.some((note) => note.includes('подтверждено после консультации')))
  assert.equal(quorum(taken.host).ok, true)
  // A later step without marks keeps it closed.
  assert.equal(absorb(taken.host, 'collected').host.db.remarks[0].status, 'settled')
})
void test('a DISPUTED of a confirmed rejection goes to the architect alone', () => {
  const repeat = marked(remark('WARN', 'disputed', { decision: 'reject' }),
    'review-2-03-worker.md', 'DISPUTED')
  const confirmed = host([repeat])
  confirmed.cycle.confirmed = [WORKER]
  const taken = absorb(confirmed, 'collected')
  assert.equal(taken.host.cycle.disputes.length, 0)
  assert.equal(taken.host.db.remarks[0].status, 'disputed')
  assert.equal(plan(taken.host, 'collected', 0, []).step.kind, 'architect')
  // The architect hears of the repeat by an event, not only from the ledger.
  const note = `Повтор DISPUTED по ${WORKER}`
  assert.ok(taken.events.some((event) => event.startsWith(note)))
  decided(taken.host.db.remarks[0], 'reject', 'rejected')
  const closed = absorb(taken.host, 'decided')
  assert.equal(closed.host.db.remarks[0].status, 'settled')
  assert.ok(closed.notes.some((note) => note.includes('ACCEPTED_REJECTION без разбора')))
})
void test('a version no check saw takes a full round', () => {
  const amended = host([])
  amended.cycle.rewritten = true
  assert.equal(plan(amended, 'collected', 0, []).step.kind, 'full')
  const unseen = host([remark('WARN', 'rejected', { decision: 'reject' })])
  assert.equal(plan(unseen, 'decided', 0, []).step.kind, 'full')
  // A version that only applied an INFO leaves without a check, by stage-2.md.
  assert.equal(plan(unseen, 'decided', 0, [WORKER]).step.kind, 'exit')
})
void test('a disputable rejection of a repeat waits for a consultation', () => {
  const repeat = marked(remark('WARN', 'disputed', { decision: 'reject' }),
    'review-2-03-worker.md', 'DISPUTED')
  const confirmed = host([repeat])
  confirmed.cycle.confirmed = [WORKER]
  const taken = absorb(confirmed, 'collected')
  const item = taken.host.db.remarks[0]
  item.history.push({
    kind: 'decision',
    source: 'architect-2-02',
    decision: { id: WORKER, decision: 'reject', reason: 'довод спорен', disputable: true }
  })
  item.status = 'rejected'
  const opened = absorb(taken.host, 'decided')
  assert.equal(opened.host.db.remarks[0].status, 'disputed')
  assert.equal(opened.host.cycle.disputes.length, 1)
  assert.deepEqual(opened.host.cycle.confirmed, [])
  // The consultation took the dispute, then the architect rejects again.
  opened.host.cycle.disputes = []
  decided(opened.host.db.remarks[0], 'reject', 'rejected')
  const closed = absorb(opened.host, 'decided')
  assert.equal(closed.host.db.remarks[0].status, 'settled')
  assert.ok(closed.notes.some((note) => note.includes('подтверждено после консультации')))
})
void test('a disputable rejection waits for the decision after its consultation', () => {
  const opened = absorb(host([
    remark('WARN', 'rejected', { decision: 'reject', disputable: true })
  ]), 'decided')
  assert.equal(opened.host.db.remarks[0].status, 'disputed')
  assert.equal(opened.host.cycle.disputes.length, 1)
  // The consultation took the dispute; the rejection after it closes the remark.
  const taken = { ...opened.host, cycle: { ...opened.host.cycle, disputes: [] } }
  const over = consultOver(taken, WORKER)
  decided(over.db.remarks[0], 'reject', 'rejected')
  const closed = absorb(over, 'decided')
  assert.equal(closed.host.db.remarks[0].status, 'settled')
  assert.deepEqual(closed.host.cycle.confirmed, [WORKER])
})
// Decisions of two turns after one consultation: a question first, then the final answer.
function twice (
  first: Partial<RemarkDecision>, second: Partial<RemarkDecision>,
  severity: Severity = 'WARN'
): ReturnType<typeof absorb> {
  const item = remark(severity, 'disputed', { decision: 'reject', disputable: true })
  const consulted = host([item])
  consulted.cycle.seen = { [WORKER]: item.history.length }
  consulted.cycle.consulted = { [WORKER]: item.history.length }
  for (const [n, decision] of [first, second].entries()) {
    item.history.push({
      kind: 'decision',
      source: `architect-2-0${String(n + 2)}`,
      decision: {
        id: WORKER, decision: 'reject', reason: 'доводы рассмотрены', ...decision
      }
    })
  }
  item.status = second.decision === 'accept' ? 'accepted' : 'rejected'
  return absorb(consulted, 'decided')
}
void test('the latest decision after a consultation decides the remark', () => {
  const disputable = twice({}, { disputable: true })
  assert.equal(disputable.host.db.remarks[0].status, 'disputed')
  assert.equal(disputable.host.cycle.disputes.length, 1)
  assert.equal(disputable.host.cycle.disputes[0].key, `${WORKER}#3`)
  assert.deepEqual(disputable.host.cycle.confirmed, [])
  const revised = twice({}, { decision: 'accept' })
  assert.equal(revised.host.db.remarks[0].status, 'accepted')
  assert.deepEqual(revised.host.cycle.confirmed, [])
  const kept = twice({ decision: 'accept' }, {})
  assert.equal(kept.host.db.remarks[0].status, 'settled')
  assert.deepEqual(kept.host.cycle.confirmed, [WORKER])
  // A disputable decision a later turn replaced goes to no consultation.
  const replaced = twice({ disputable: true }, { decision: 'accept' })
  assert.equal(replaced.host.cycle.disputes.length, 0)
  assert.equal(replaced.host.db.remarks[0].status, 'accepted')
  // A CRIT, whose rejection closes it as settled, goes the same way.
  const crit = twice({}, { disputable: true }, 'CRIT')
  assert.equal(crit.host.db.remarks[0].status, 'disputed')
  assert.equal(crit.host.cycle.disputes.length, 1)
  assert.deepEqual(crit.host.cycle.confirmed, [])
  const settled = twice({ decision: 'accept' }, {}, 'CRIT')
  assert.equal(settled.host.db.remarks[0].status, 'settled')
  assert.deepEqual(settled.host.cycle.confirmed, [WORKER])
})
void test('the turn after a consultation of a final answer decides only the disputes',
  () => {
    const other = 'review-2-01-worker.md:2'
    const fixed = remark('WARN', 'accepted', { decision: 'accept' })
    const disputed: Remark = {
      ...remark('WARN', 'rejected', { decision: 'reject', disputable: true }),
      id: other
    }
    const taken = absorb(host([fixed, disputed]), 'decided')
    assert.equal(plan(taken.host, 'decided', 0, []).step.kind, 'consult')
    // The final answer fixed the accepted remark in its version already.
    assert.equal(taken.host.db.remarks[0].status, 'done')
    const cycle = { ...taken.host.cycle, disputes: [] }
    const over = consultOver({ ...taken.host, cycle }, other)
    assert.equal(plan(over, 'collected', 1, []).step.kind, 'architect')
    // The rejection is confirmed without a new version.
    const confirm: RemarkDecision = {
      id: other, decision: 'reject', reason: 'доводы рассмотрены'
    }
    assert.deepEqual(decisionProblems(over.db, [confirm], true), [])
    assert.equal(needsFix(over.db, [confirm]), false)
    decided(over.db.remarks[1], 'reject', 'rejected')
    const closed = absorb(over, 'decided')
    assert.equal(closed.host.db.remarks[1].status, 'settled')
    const next = plan(closed.host, 'decided', 0, []).step
    assert.equal(next.kind, 'recheck')
    assert.deepEqual(next.kind === 'recheck' ? next.checks.map((item) => item.id) : [],
      [WORKER])
  })
void test('an INFO applied without a check stays so through a consultation', () => {
  const other = 'review-2-01-worker.md:2'
  const info = remark('INFO', 'accepted', { decision: 'accept' })
  const disputed: Remark = {
    ...remark('WARN', 'rejected', { decision: 'reject', disputable: true }),
    id: other
  }
  const taken = absorb(host([info, disputed]), 'decided')
  assert.deepEqual(taken.unchecked, [WORKER])
  assert.equal(plan(taken.host, 'decided', 0, taken.unchecked).step.kind, 'consult')
  const cycle = { ...taken.host.cycle, disputes: [] }
  const over = consultOver({ ...taken.host, cycle }, other)
  decided(over.db.remarks[1], 'reject', 'rejected')
  // The final answer after the consultation leaves the version without a full round.
  const closed = absorb(over, 'decided')
  assert.deepEqual(closed.unchecked, [WORKER])
  assert.equal(plan(closed.host, 'decided', 0, closed.unchecked).step.kind, 'exit')
  // A next version is not the one the INFO went into.
  const spec = { ...closed.host.spec, path: '/run/spec-v03.md' }
  const next = absorb({ ...closed.host, spec }, 'decided')
  assert.deepEqual(next.unchecked, [])
  assert.equal(plan(next.host, 'decided', 0, next.unchecked).step.kind, 'full')
})
void test('an INFO rejected after it was applied leaves the unchecked', () => {
  const other = 'review-2-01-worker.md:2'
  // The reject took the criteria.md line off the INFO, as recordDecisions does.
  const info: Remark = {
    ...remark('INFO', 'rejected', { decision: 'reject' }), criterion: undefined
  }
  const fixed: Remark = {
    ...remark('WARN', 'accepted', { decision: 'accept' }), id: other
  }
  const stale = host([info, fixed])
  stale.cycle.seen = { [WORKER]: info.history.length, [other]: fixed.history.length }
  stale.cycle.applied = { spec: SPEC, ids: [WORKER] }
  const taken = absorb(stale, 'decided')
  assert.deepEqual(taken.unchecked, [])
  assert.equal(taken.host.cycle.applied, undefined)
  const next = plan(taken.host, 'decided', 0, taken.unchecked)
  assert.deepEqual(next.deferred, [other])
  // The fix of the WARN of the same version goes to deferred.md.
  const change = deferFixes(taken.host.db, 'spec-v02.md', next.deferred)
  assert.deepEqual(change.problems, [])
  assert.deepEqual(change.db.deferred, [{ spec: 'spec-v02.md', ids: [other] }])
})
void test('a full round of the version takes its INFO off the unchecked', () => {
  const info = remark('INFO', 'accepted', { decision: 'accept' })
  const taken = absorb(host([info]), 'decided')
  assert.deepEqual(taken.unchecked, [WORKER])
  const cycle = fullRoundState(taken.host, '/run/spec-v02-changes.diff')
  assert.equal(cycle.applied, undefined)
  const next = absorb({ ...taken.host, cycle }, 'decided')
  assert.deepEqual(next.unchecked, [])
  assert.deepEqual(plan(next.host, 'decided', 0, next.unchecked).deferred, [])
})
