// cspell:ignore relim Перепроверка ревью ревьюеры Регламент регламента спека спеки
// The shared parts of the scenarios of stage 2, from the stands of
// 20261225-01-review-assignments (assignments 1–3), 20261225-02-remark-decisions
// (decisions 1–3), 20261225-04-review-next-step (next-step 1–3) and
// 20261225-06-review-limits (limits 1–4), on the real stages: the architect of stage 1
// writes the spec, the scenario goes on in spec-review, the executor of stage 3 is held.
// The scenario files hold the scenario bodies.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
import {
  ARCH_HEAD, REMARKS_HEAD, REVIEW_HEAD, assertSetUp, type Call, cut, launch, type Session
} from '../lib/harness.ts'
import type { Rule } from '../lib/provider.ts'
export const A = 'worker'
export const B = 'lead'
const RECHECK_HEAD = 'Перепроверка исправлений спеки'
const BACK = 'Ответ не прошёл проверку регламента'
export const sha256Of = (file: string): string =>
  createHash('sha256').update(readFileSync(file)).digest('hex')
const inspectionSpec: Rule = {
  id: 'arch-spec', role: 'architect', has: ARCH_HEAD, kind: 'spec'
}
const executorHold: Rule = { id: 'exec-hold', role: 'executor', hold: 'exec', max: 1 }
// The first call of every turn of an agent: the turns after a tool result are not.
export const starts = (s: Session, role: string, model?: string): Call[] => s.calls()
  .filter((call) => call.agent && call.role === role &&
    (model === undefined || call.model === model) && call.results === '')
export const remarkTurns = (s: Session): Call[] =>
  starts(s, 'architect').filter((call) => call.lastUser.includes(REMARKS_HEAD))
interface Remark { id: string, status: string }
export interface ReviewData {
  step: string
  spec: { path: string, sha256: string }
  db: { remarks: Remark[] }
  reviewers: Array<{ name: string, state: string, returns: number }>
}
interface ReviewResult { path: string, sha256: string, db: { remarks: Remark[] } }
function reviewData (s: Session): ReviewData {
  const stage = s.now().stage
  assert.ok(stage !== undefined && stage.id === 'spec-review', 'the spec-review stage')
  return stage.data as ReviewData
}
export const reviewResult = (s: Session): ReviewResult | undefined =>
  s.state()?.results['spec-review'] as ReviewResult | undefined
export const status = (remarks: Remark[], id: string): string | undefined =>
  remarks.find((remark) => remark.id === id)?.status
function reviewerRules (kind: string): Rule[] {
  const reviewer = {
    role: 'reviewer', has: REVIEW_HEAD, dynamic: 'reviewer', kind, first: A
  } as const
  return [
    { id: 'rev-go', phase: 'start', ...reviewer },
    { id: 'rev-done', phase: 'after', ...reviewer }
  ]
}
// assignments 1–3: both reviewers answer, the file of A goes back once, the round is
// collected and the architect is asked; kind no-plan: A writes no plan first.
export async function reviewRound (s: Session, kind: string): Promise<void> {
  s.play([
    inspectionSpec,
    ...reviewerRules(kind),
    { id: 'remarks-hold', role: 'architect', has: REMARKS_HEAD, hold: 'remarks' }
  ])
  await launch(s)
  await s.line('замечания раунда 01 собраны', 240_000)
  await s.held('remarks')
  const ledger = s.ledger()
  const dir = s.dir()
  const must = kind === 'no-plan'
    ? 'нет плана'
    : 'файлы ревью не прошли проверку (1 подряд)'
  const expected = ['этап 2, раунд 01: спека',
    'ревьюеры stand/worker:off, stand/lead:off', must, 'замечания раунда 01 собраны']
  for (const line of expected) {
    assert.ok(ledger.includes(line), `the ledger has "${line}"`)
  }
  assert.ok(!ledger.includes('(2 подряд)'), 'one return only')
  for (const name of [A, B]) {
    const plan = join(dir, `plan-reviewer-2-01-${name}.md`)
    assert.ok(existsSync(plan) && statSync(plan).size > 0, `the plan of ${name}`)
    assert.ok(existsSync(join(dir, `review-2-01-${name}.md`)), `the file of ${name}`)
  }
  const remarks = readFileSync(join(dir, 'remarks-2-01.md'), 'utf8')
  assert.ok(remarks.includes('review-2-01-worker.md:1 [WARN]'), 'remarks-2-01.md')
  const data = reviewData(s)
  assert.equal(data.step, 'architect')
  assert.deepEqual(data.db.remarks.map((remark) => remark.id),
    ['review-2-01-worker.md:1'])
  assert.deepEqual(data.reviewers.map((r) => [r.name, r.state, r.returns]),
    [[A, 'done', 0], [B, 'done', 0]])
  // The return went to the same session: its model saw two user messages in a row of
  // one conversation and no second session was spawned for the reviewer.
  const mine = s.calls().filter((call) => call.role === 'reviewer' && call.who === A)
  assert.equal(mine.length, 4, 'four provider calls of A: two per turn')
  const users = mine[0].users
  assert.deepEqual(mine.map((call) => call.users), [users, users, users + 1, users + 1],
    'the second turn continues the session of A')
  const keys = Object.keys(s.now().agents)
    .filter((key) => key.startsWith('reviewer/') && key.includes(A))
  assert.deepEqual(keys, ['reviewer/stand/worker:off'], 'one agent of A, no second spawn')
  assert.equal(s.now().agents[keys[0]].runIds.length, 2, 'the spawn and the resume')
  const first = readdirSync(dir)
    .filter((name) => /^assignment-reviewer-2-.*-worker\.md$/.test(name)).sort()[0]
  const text = readFileSync(join(dir, first), 'utf8')
  const parts = ['review-2-01-worker.md', 'plan-reviewer-2-01-worker.md', 'spec-v01.md',
    'task.md']
  for (const part of parts) {
    assert.ok(text.includes(part), `the first assignment of A has ${part}`)
  }
  const back = 'Регламент вернул ответ: файлы ревью не прошли проверку.'
  assert.ok(mine[2].lastUser.includes(back),
    `the return text: ${cut(mine[2].lastUser, 300)}`)
  assertSetUp(s)
}
// decisions 1–3: the architect accepts the remark of A with a new version; kind
// none-first: its first answer none goes back. The recheck of A is held.
export async function decisions (s: Session, kind: string): Promise<void> {
  const architect = {
    role: 'architect', has: REMARKS_HEAD, dynamic: 'architect', kind, first: A
  } as const
  // none-first: the return to the architect is held until the check of no criteria.md.
  const back: Rule[] = kind === 'none-first'
    ? [{ id: 'arch-back', phase: 'start', ...architect, has: BACK, hold: 'back', max: 1 }]
    : []
  s.play([
    inspectionSpec,
    ...back,
    { id: 'recheck-hold', role: 'reviewer', has: RECHECK_HEAD, hold: 'recheck' },
    ...reviewerRules(''),
    { id: 'arch-go', phase: 'start', ...architect },
    { id: 'arch-done', phase: 'after', ...architect }
  ])
  await launch(s)
  if (kind === 'none-first') {
    // The line comes before the held return; criteria.md may come only from its answer.
    await s.held('back', 240_000)
    assert.ok(s.ledger().includes('ответ архитектора не прошёл проверку (1 подряд)'))
    assert.ok(!existsSync(join(s.dir(), 'criteria.md')), 'no criteria.md after the none')
    s.release('back')
  }
  await s.held('recheck', 240_000)
  const spec = join(s.dir(), 'spec-v02.md')
  const sha = sha256Of(spec)
  const data = reviewData(s)
  assert.equal(status(data.db.remarks, 'review-2-01-worker.md:1'), 'accepted')
  assert.deepEqual(data.spec, { path: spec, sha256: sha })
  assert.ok(readFileSync(join(s.dir(), 'criteria.md'), 'utf8').includes('K01'), 'K01')
  assert.ok(existsSync(join(s.dir(), 'spec-v02-changes.diff')), 'spec-v02-changes.diff')
  assert.ok(existsSync(join(s.dir(), 'remarks-2-01.md')), 'remarks-2-01.md')
  const ledger = s.ledger()
  for (const line of ['замечания раунда 01 собраны', `версия спеки: ${spec} ${sha}`]) {
    assert.ok(ledger.includes(line), `the ledger has "${line}"`)
  }
  const mine = s.calls().filter((call) => call.role === 'architect' &&
    call.lastUser.includes(REMARKS_HEAD))
  if (kind !== 'none-first') {
    assert.equal(mine.length, 2, 'two provider calls: the file and the answer')
  } else {
    assert.equal(mine.length, 3, 'three calls: none, then the file and the answer')
    const users = mine[0].users
    assert.deepEqual(mine.map((call) => call.users), [users, users + 1, users + 1],
      'the same session of the architect')
    const keys = Object.keys(s.now().agents).filter((key) => key.startsWith('architect/'))
    assert.equal(keys.length, 1, 'one agent of the architect, no second spawn')
    assert.equal(s.now().agents[keys[0]].runIds.length, 3,
      'three runs of the one agent: stage 1, the remarks and the return')
    const back = mine[1].lastUser
    assert.ok(back.includes('События регламента:'), 'events of the regulation')
    const problem = 'нет решения по review-2-01-worker.md:1 (open)'
    assert.ok(back.includes(problem), cut(back, 600))
  }
  assertSetUp(s)
}
// The reviewer and the architect of the rounds: each starts a turn and then answers.
function roundRules (reviewer: Omit<Rule, 'id'>, architect: Omit<Rule, 'id'>): Rule[] {
  return [
    { id: 'rev-go', phase: 'start', ...reviewer },
    { id: 'rev-done', phase: 'after', ...reviewer },
    { id: 'arch-go', phase: 'start', ...architect },
    { id: 'arch-done', phase: 'after', ...architect }
  ]
}
export function cycleRules (kind: string): Rule[] {
  return [
    inspectionSpec,
    executorHold,
    ...roundRules({ role: 'reviewer', dynamic: 'cycle-reviewer', kind, first: A }, {
      role: 'architect', has: REMARKS_HEAD, dynamic: 'cycle-architect', first: A
    })
  ]
}
export async function toExit (s: Session): Promise<ReviewResult> {
  await launch(s)
  await s.held('exec', 300_000)
  const result = reviewResult(s)
  assert.ok(result !== undefined, 'the result of spec-review')
  return result
}
export function relimRules (kind: string, extra: Rule[] = []): Rule[] {
  return [
    inspectionSpec,
    ...extra,
    executorHold,
    ...roundRules({ role: 'reviewer', dynamic: 'relim-reviewer', kind, first: A }, {
      role: 'architect', has: REMARKS_HEAD, dynamic: 'relim-architect'
    })
  ]
}
export const executorRequest = (s: Session): Call | undefined =>
  s.holds().find((hold) => hold.role === 'executor')
export function approvedChecks (s: Session, spec: string): ReviewResult {
  const out = reviewResult(s)
  assert.ok(out !== undefined, 'the result of spec-review')
  assert.equal(out.path, spec)
  assert.equal(out.sha256, sha256Of(spec))
  assert.ok(s.ledger().includes(`одобрена версия ${spec} ${out.sha256}`), 'the approval')
  const hold = executorRequest(s)
  assert.ok(hold !== undefined, 'the executor request is there')
  assert.ok(hold.lastUser.includes(basename(spec)), `the request carries ${spec}`)
  assert.ok(!hold.lastUser.includes('spec-v01.md') || spec.endsWith('spec-v01.md'),
    'no older spec in the request')
  assertSetUp(s)
  return out
}
