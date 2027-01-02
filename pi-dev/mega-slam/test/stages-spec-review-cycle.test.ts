// cspell:ignore воспроизводится reclosed
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { AgentFailure, RequestSpec, StageContext } from '../src/core/stage.ts'
import {
  absorb, batchAnswer, batchFailure, consultOver, cycleState, EXPERT, fullRoundState,
  plan, quorum, recheckSince, startRecheck, verdictOf, type CycleConfig, type CycleHost
} from '../src/stages/spec-review/cycle.ts'
import { decisionProblems, needsFix } from '../src/stages/spec-review/decisions.ts'
import {
  deferFixes, emptyRemarkDb, recordDecisions, type Mark, type Remark,
  type RemarkDecision, type RemarkStatus, type Severity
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
void test('half of the approvals is no quorum', () => {
  const half = host([])
  half.reviewers[0].verdict = undefined
  assert.deepEqual(quorum(half), { working: 2, approved: 1, open: [], ok: false })
  half.reviewers[0].verdict = 'APPROVED'
  assert.equal(quorum(half).ok, true)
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
function fakeContext (sent: RequestSpec[], runDir = '/run'): StageContext {
  return {
    state: { runDir },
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
  const other = { ...remark('WARN', 'open'), id: 'review-2-01-lead.md:1', author: 'lead' }
  const final = host([remark('WARN', 'accepted', {}), other])
  final.base = { ...final.base, reports: '`/run/report-executor-01.md`' }
  const done = await startRecheck(fakeContext(sent), final, [final.db.remarks[0]],
    '/run/diff-02-round.patch', config)
  assert.equal(done.host.cycle.steps, final.cycle.steps + 1)
  assert.equal(sent[0].data.review_path, '/run/review-2-01-worker.md')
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
  assert.ok(repeat?.remarks.includes(`${line}; решение: accept – верно`))
})
void test('a second recheck of a round writes its own file', async () => {
  const sent: RequestSpec[] = []
  const fixed = host([remark('WARN', 'accepted', {})])
  const first = await startRecheck(fakeContext(sent), fixed, fixed.db.remarks,
    '/run/spec-v02-changes.diff', CONFIG)
  await startRecheck(fakeContext(sent), first.host, fixed.db.remarks,
    '/run/spec-v03-changes.diff', CONFIG)
  assert.deepEqual(sent.map((spec) => spec.data.recheck_path),
    ['/run/recheck-2-01-01-worker.md', '/run/recheck-2-01-02-worker.md'])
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
// The host after the academy of the expert lead, whose remark is the only one.
function academy (remarks: Remark[]): CycleHost {
  const found = host(remarks.map((item) => ({ ...item, author: `${EXPERT}lead` })))
  return {
    ...found,
    experts: [{
      model: 'fake/lead:high',
      name: 'lead',
      review: '/run/review-4-02-lead.md',
      state: 'done',
      verdict: 'REVISE'
    }]
  }
}
function checkedByExpert (of: CycleHost): CycleHost {
  return { ...of, cycle: { ...of.cycle, expertChecks: [WORKER] } }
}
void test('a full round keeps the version before a fix of an expert CRIT', () => {
  const numbered = (n: number, item: Remark): Remark =>
    ({ ...item, id: `review-4-02-lead.md:${String(n)}` })
  const of = academy([
    numbered(1, remark('CRIT', 'accepted', {})),
    numbered(2, { ...remark('CRIT', 'done', {}), severity: 'WARN' }),
    numbered(3, remark('CRIT', 'rejected', { decision: 'reject' })),
    numbered(4, remark('WARN', 'accepted', {})),
    numbered(5, remark('CRIT', 'done', {}))
  ])
  const reviewer = { ...remark('CRIT', 'accepted', {}), id: 'review-4-01-lead.md:1' }
  of.db.remarks.push(reviewer)
  of.cycle.since = { 'review-4-02-lead.md:5': '/run/spec-v00.md' }
  of.cycle.checked = '/run/spec-v01.md'
  assert.deepEqual(fullRoundState(of, '/run/spec-v02-changes.diff').since, {
    'review-4-02-lead.md:1': '/run/spec-v01.md',
    'review-4-02-lead.md:2': '/run/spec-v01.md',
    'review-4-02-lead.md:5': '/run/spec-v00.md'
  })
})
void test('a fixed CRIT of an expert takes a full round only without its recheck', () => {
  const fixed = academy([remark('CRIT', 'accepted', {})])
  assert.equal(plan(fixed, 'decided', 0, []).step.kind, 'recheck')
  assert.equal(plan(checkedByExpert(fixed), 'decided', 0, []).step.kind, 'full')
  const gone = academy([remark('CRIT', 'accepted', {})])
  for (const expert of gone.experts ?? []) expert.state = 'failed'
  assert.equal(plan(gone, 'decided', 0, []).step.kind, 'full')
  const raised = academy([remark('CRIT', 'accepted', {})])
  raised.db.remarks[0].id = 'recheck-4-02-01-lead.md:1'
  assert.equal(plan(raised, 'decided', 0, []).step.kind, 'full')
})
void test('a fixed expert CRIT waiting after a round needs its recheck or a round',
  () => {
    const waiting = academy([remark('CRIT', 'done', {})])
    assert.equal(plan(waiting, 'collected', 0, []).step.kind, 'recheck')
    assert.equal(plan(checkedByExpert(waiting), 'collected', 0, []).step.kind, 'full')
    assert.equal(plan(checkedByExpert(waiting), 'collected', 1, []).step.kind,
      'architect')
  })
void test('a rejected expert CRIT or WARN is disputed by itself, an INFO is not', () => {
  for (const severity of ['CRIT', 'WARN'] as const) {
    const taken = absorb(academy([
      remark(severity, 'rejected', { decision: 'reject' })
    ]), 'decided')
    assert.equal(taken.host.db.remarks[0].status, 'disputed', severity)
    assert.ok(taken.host.cycle.disputes[0].question.endsWith(
      'Отклонено замечание академии.'), severity)
  }
  const info = absorb(academy([
    remark('INFO', 'rejected', { decision: 'reject' })
  ]), 'decided')
  assert.equal(info.host.cycle.disputes.length, 0)
  const own = absorb(host([remark('CRIT', 'rejected', { decision: 'reject' })]),
    'decided')
  assert.equal(own.host.cycle.disputes.length, 0)
})
// The architect rejects again after the consultation of the dispute.
function rejectedTwice (of: CycleHost): CycleHost {
  const disputed = consultOver(absorb(of, 'decided').host, WORKER)
  disputed.db.remarks[0].history.push({
    kind: 'decision',
    source: 'architect-4-02',
    decision: { id: WORKER, decision: 'reject', reason: 'не бывает' }
  })
  disputed.db.remarks[0].status = 'rejected'
  return absorb({ ...disputed, cycle: { ...disputed.cycle, disputes: [] } },
    'decided').host
}
void test('a confirmed rejection of an expert CRIT waits for an answer to it', () => {
  const rejected = (): Remark => remark('CRIT', 'rejected', { decision: 'reject' })
  const crit = rejectedTwice(academy([rejected()]))
  assert.equal(crit.db.remarks[0].status, 'rejected')
  assert.deepEqual(crit.cycle.confirmed, [WORKER])
  const warn = rejectedTwice(
    academy([remark('WARN', 'rejected', { decision: 'reject' })]))
  assert.equal(warn.db.remarks[0].status, 'settled')
  // A mark of the recheck before the rejection answers nothing.
  const marked = rejected()
  marked.history.splice(1, 0, {
    kind: 'mark', source: 'recheck-4-02-01-lead.md', mark: 'NOT ADDRESSED', text: ''
  })
  const before = rejectedTwice(checkedByExpert(academy([marked])))
  assert.equal(before.db.remarks[0].status, 'rejected')
})
void test('a full round decides a CRIT its expert has answered about', () => {
  for (const answered of [true, false]) {
    const lowered = remark('CRIT', 'accepted', { severity: 'WARN' })
    lowered.severity = 'WARN'
    lowered.history.push({
      kind: 'mark', source: 'review-4-03-worker.md', mark: 'ADDRESSED', text: ''
    })
    const of = academy([lowered])
    const taken = absorb(answered ? checkedByExpert(of) : of, 'collected')
    assert.equal(taken.host.db.remarks[0].status, answered ? 'addressed' : 'done')
  }
})
void test('an expert and a reviewer of one model recheck in files of their own',
  async () => {
    const sent: RequestSpec[] = []
    const of = academy([remark('CRIT', 'accepted', {})])
    const reviewer = {
      ...remark('WARN', 'accepted', {}), id: 'review-4-01-lead.md:1', author: 'lead'
    }
    const both = { ...of, db: { ...of.db, remarks: [...of.db.remarks, reviewer] } }
    const config = { ...CONFIG, expert: { stage: 'execution', name: 'expert-recheck' } }
    const done = await startRecheck(fakeContext(sent), both, both.db.remarks,
      '/run/diff-02-from-01.patch', config)
    assert.deepEqual(sent.map((spec) => spec.role), ['expert', 'reviewer'])
    assert.deepEqual(sent.map((spec) => spec.template.name),
      ['expert-recheck', 'reviewer-recheck'])
    const members = done.host.cycle.batch?.members ?? []
    assert.equal(new Set(members.map((item) => item.path)).size, 2)
    assert.equal(new Set(sent.map((spec) => spec.purpose)).size, 2)
    assert.ok(members.every((item) => item.name === 'lead'))
  })
void test('a full round keeps a rejected expert CRIT only before an answer to it', () => {
  for (const answered of [false, true]) {
    const rejected = marked(remark('CRIT', 'settled', { decision: 'reject' }),
      'review-4-03-worker.md', 'ACCEPTED_REJECTION')
    const of = academy([rejected])
    of.cycle.confirmed = [WORKER]
    const taken = absorb(answered ? checkedByExpert(of) : of, 'collected')
    assert.equal(taken.host.db.remarks[0].status, answered ? 'settled' : 'rejected')
    assert.equal(plan(taken.host, 'collected', 0, []).step.kind,
      answered ? 'exit' : 'recheck')
  }
})
void test('a lowered CRIT stays accepted with no mark on its fix or a refusal', () => {
  for (const marks of [[], ['NOT ADDRESSED']] as const) {
    const lowered = remark('CRIT', 'accepted', { severity: 'WARN' })
    lowered.severity = 'WARN'
    for (const mark of marks) marked(lowered, 'review-2-02-lead.md', mark)
    const first = absorb(host([lowered]), 'collected')
    assert.equal(first.host.db.remarks[0].status, 'accepted')
    const again = absorb(first.host, 'collected')
    assert.equal(again.host.db.remarks[0].status, 'accepted')
    assert.equal(plan(again.host, 'collected', 0, []).step.kind, 'architect')
  }
})
const EXPERTS: CycleConfig = {
  ...CONFIG, expert: { stage: 'execution', name: 'expert-recheck' }
}
const OTHER = 'review-4-02-worker.md:1'
// The experts lead and worker found a CRIT each, both accepted into the line K01.
function twoExperts (
  first: Partial<Remark> = {}, second: Partial<Remark> = {}
): CycleHost {
  const of = academy([{ ...remark('CRIT', 'accepted', {}), ...first }])
  const other: Remark = {
    ...remark('CRIT', 'accepted', {}),
    id: OTHER,
    author: `${EXPERT}worker`,
    ...second
  }
  const worker = {
    model: 'fake/worker:medium',
    name: 'worker',
    review: '/run/review-4-02-worker.md',
    state: 'done'
  }
  return {
    ...of,
    db: { ...of.db, remarks: [...of.db.remarks, other] },
    experts: [...of.experts ?? [], worker]
  }
}
// The architect joins both CRITs in one line of criteria.md and then rejects them.
function rejectedTogether (): CycleHost {
  const of = twoExperts({ criterion: undefined }, { criterion: undefined })
  const accept = (id: string, property: string): RemarkDecision =>
    ({ id, decision: 'accept', reason: 'верно', property, scope: 'вся' })
  const accepted = recordDecisions(of.db,
    [accept(WORKER, 'данные'), accept(OTHER, 'K01')], 'architect-4-02')
  assert.deepEqual(accepted.db.remarks.map((item) => item.criterion), [1, 1])
  const rejected = recordDecisions(accepted.db, [WORKER, OTHER].map((id) =>
    ({ id, decision: 'reject', reason: 'довод' })), 'architect-4-03')
  assert.deepEqual(rejected.problems, [])
  return { ...of, db: rejected.db }
}
void test('one expert rechecks the CRIT of one criteria line two experts found',
  async () => {
    for (const [of, expected] of [
      [twoExperts(), [[WORKER, OTHER]]],
      [twoExperts({}, { criterion: 2 }), [[WORKER], [OTHER]]],
      [twoExperts({ criterion: undefined }, { criterion: undefined }),
        [[WORKER], [OTHER]]],
      [rejectedTogether(), [[WORKER], [OTHER]]]
    ] as const) {
      const sent: RequestSpec[] = []
      const done = await startRecheck(fakeContext(sent), of, of.db.remarks,
        '/run/diff-02-from-01.patch', EXPERTS)
      const members = done.host.cycle.batch?.members ?? []
      assert.deepEqual(members.map((item) => item.ids), expected)
      assert.deepEqual(sent.map((spec) => spec.role), expected.map(() => 'expert'))
      assert.equal(sent[0].model, 'fake/lead:high')
    }
  })
async function fails (ctx: StageContext, of: CycleHost, n: number): Promise<CycleHost> {
  const member = of.cycle.batch?.members[n]
  assert.ok(member !== undefined)
  const failure: AgentFailure =
    { agentKey: member.model, purpose: member.purpose, reason: 'нет', kind: 'model' }
  const result = await batchFailure(ctx, of, failure, EXPERTS)
  assert.ok(result !== undefined)
  return result.host
}
void test('a failed expert of a joined CRIT leaves the turn to the other', async () => {
  const sent: RequestSpec[] = []
  const ctx = fakeContext(sent)
  const of = twoExperts()
  const started = await startRecheck(ctx, of, of.db.remarks,
    '/run/diff-02-from-01.patch', EXPERTS)
  const failed = await fails(ctx, started.host, 0)
  await startRecheck(ctx, failed, [failed.db.remarks[1]],
    '/run/diff-02-from-01.patch', EXPERTS)
  assert.deepEqual(sent.map((spec) => [spec.role, spec.model]),
    [['expert', 'fake/lead:high'], ['expert', 'fake/worker:medium']])
})
void test('experts that failed have checked nothing of the version', async () => {
  const runDir = await mkdtemp(join(tmpdir(), 'mega-slam-cycle-'))
  try {
    const ctx = fakeContext([], runDir)
    const of = twoExperts({}, { criterion: 2 })
    const started = await startRecheck(ctx, of, of.db.remarks,
      '/run/diff-02-from-01.patch', EXPERTS)
    const first = await fails(ctx, started.host, 0)
    const second = await fails(ctx, first, 1)
    const before = of.cycle.checked
    assert.equal(second.cycle.checked, SPEC)
    assert.deepEqual(second.cycle.since, { [WORKER]: before, [OTHER]: before })
    const cycle = fullRoundState(second, '/run/spec-v02-changes.diff')
    assert.deepEqual(cycle.since, second.cycle.since)
    const again = await startRecheck(ctx, { ...second, cycle }, [second.db.remarks[1]],
      '/run/diff-02-from-01.patch', EXPERTS)
    const member = again.host.cycle.batch?.members[0]
    assert.ok(member !== undefined)
    await writeFile(member.path, `${OTHER} ADDRESSED\n`)
    const answer = {
      agentKey: member.model,
      role: 'reviewer' as const,
      model: member.model,
      purpose: member.purpose,
      value: { path: member.path },
      text: ''
    }
    const accepted = await batchAnswer(ctx, again.host, answer, EXPERTS)
    assert.equal(accepted.kind, 'over')
    assert.deepEqual(accepted.host.cycle.since, { [WORKER]: before })
  } finally {
    await rm(runDir, { recursive: true, force: true })
  }
})
void test('a repeated failure keeps the earlier version of the change', async () => {
  const ctx = fakeContext([])
  const of = twoExperts()
  const started = await startRecheck(ctx, of, of.db.remarks,
    '/run/diff-02-from-01.patch', EXPERTS)
  const failed = await fails(ctx, started.host, 0)
  const cycle = fullRoundState(failed, '/run/spec-v02-changes.diff')
  const again = await startRecheck(ctx, { ...failed, cycle }, [failed.db.remarks[1]],
    '/run/diff-02-from-01.patch', EXPERTS)
  assert.equal(again.host.cycle.batch?.members[0].expert, true)
  const twice = await fails(ctx, again.host, 0)
  assert.equal(twice.cycle.since?.[OTHER], of.cycle.checked)
  const versions = [{ diff: of.cycle.checked }, { diff: SPEC }]
  const checks = [twice.db.remarks[1]]
  assert.equal(recheckSince({ ...twice, versions }, checks), of.cycle.checked)
})
void test('a declined recheck or a pi-subagents error records no version', async () => {
  const ctx = fakeContext([])
  const of = twoExperts()
  const started = await startRecheck(ctx, of, of.db.remarks,
    '/run/diff-02-from-01.patch', EXPERTS)
  const member = started.host.cycle.batch?.members[0]
  assert.ok(member !== undefined)
  const failure: AgentFailure = {
    agentKey: member.model, purpose: member.purpose, reason: 'нет ответа', kind: 'launch'
  }
  assert.equal(await batchFailure(ctx, started.host, failure, EXPERTS), undefined)
  assert.equal(started.host.cycle.since, undefined)
})
