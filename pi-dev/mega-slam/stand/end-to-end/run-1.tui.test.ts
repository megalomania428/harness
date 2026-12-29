// cspell:ignore доработчик доработчика спека
// The stand scenario end-to-end 1 in the terminal TUI.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ExecutionData } from '../../src/stages/execution/executor.ts'
import { committed, finalRules, turn } from '../execution/helpers.ts'
import {
  AMEND_HEAD, amendTask, answerQuestions, ARCH_HEAD, assertSetUp, CHECK_HEAD, FIXER_HEAD,
  launch, REMARKS_HEAD, REVIEW_HEAD, SCOUT_HEAD, SPEC_RECHECK_HEAD, type Session, tui
} from '../lib/harness.ts'
import type { Rule } from '../lib/provider.ts'
const FIRST = 'worker'
const NONE = 'действие архитектора по поправке: none'
// The agents that wait for the scenario: an amendment comes while they work.
const HOLDS: Record<string, string> = {
  'scout-facts': 'scout', 'exec-go': 'exec', 'final-rev-go': 'final'
}
// One inspection with questions, one WARN of a reviewer on the spec, questions and one
// spec of fixes on the check, one WARN of the academy.
function rules (): Rule[] {
  const architect = { role: 'architect' } as const
  const reviewer = { role: 'reviewer' } as const
  const none = { action: 'none', reason: 'стенд: работу не меняет' }
  const all: Rule[] = [
    { id: 'amend', ...architect, has: AMEND_HEAD, json: none },
    {
      id: 'arch-inspect',
      ...architect,
      has: ARCH_HEAD,
      kind: 'inspect',
      mode: 'all',
      questions: true
    },
    { id: 'scout-facts', role: 'scout', has: SCOUT_HEAD, kind: 'scout' },
    {
      id: 'arch-facts',
      ...architect,
      has: 'Итог – инспекция',
      summary: 'all',
      kind: 'spec',
      files: true
    },
    ...turn('spec-recheck',
      { ...reviewer, has: SPEC_RECHECK_HEAD, dynamic: 'cycle-reviewer' }),
    ...turn('spec-review',
      { ...reviewer, has: REVIEW_HEAD, dynamic: 'reviewer', first: FIRST }),
    ...turn('spec-remarks',
      { ...architect, has: REMARKS_HEAD, dynamic: 'architect', first: FIRST }),
    { id: 'check-ask', ...architect, has: CHECK_HEAD, kind: 'ask', max: 1 },
    { id: 'check-fix', ...architect, has: CHECK_HEAD, kind: 'check', max: 1 },
    ...turn('fix', { role: 'fixer', has: FIXER_HEAD, dynamic: 'fixer' }),
    ...finalRules('WARN')
  ]
  return all.map((rule) =>
    rule.id in HOLDS ? { ...rule, hold: HOLDS[rule.id] } : rule)
}
const amendment = (n: number): string => `Поправка стенда номер ${String(n)}`
const count = (text: string, part: string): number => text.split(part).length - 1
// The amendment of the task on the stage, answered by the architect with none.
async function amended (s: Session, n: number, stage: string): Promise<void> {
  assert.equal(s.now().stage?.id, stage)
  await amendTask(s, amendment(n))
  await s.until(`the answer to amendment ${String(n)}`, () =>
    count(s.ledger(), NONE) === n, 120_000)
  await s.settled('no amendment in the queue', (state) => state.amends.length === 0)
}
interface Spec { path: string, sha256: string }
function checkSpec (s: Session, spec: Spec, version: string): void {
  assert.equal(spec.path, join(s.dir(), `spec-${version}.md`))
  const sha = createHash('sha256').update(readFileSync(spec.path)).digest('hex')
  assert.equal(spec.sha256, sha, `the SHA256 of ${version}`)
}
// end-to-end 1: /mega-slam up to the commit on the real stages in the same sessions,
// with the forms of stages 1 and 3 and an amendment on stages 1, 3 and 4.
export async function endToEnd (s: Session): Promise<void> {
  s.play(rules())
  await launch(s)
  await s.held('scout', 120_000)
  await answerQuestions(s)
  await s.until('the answers of stage 1', () =>
    s.file('decisions.md').includes('учесть всё'))
  await amended(s, 1, 'inspection')
  s.release('scout')
  const executor = await s.held('exec', 300_000)
  const results = s.now().results
  checkSpec(s, (results.inspection as { spec: Spec }).spec, 'v01')
  checkSpec(s, results['spec-review'] as Spec, 'v02')
  const dir = s.dir()
  for (const name of ['spec-v02.md', 'spec-v02-files', 'spec-v02-replace.diff']) {
    assert.ok(executor.lastUser.includes(join(dir, name)), `the executor gets ${name}`)
  }
  await amended(s, 2, 'execution')
  s.release('exec')
  await answerQuestions(s)
  await s.held('final', 300_000)
  const reviewed = s.now().stage?.data as ExecutionData
  const carried = reviewed.final?.db.remarks
    .find((item) => item.id === 'review-2-01-worker.md:1')
  assert.equal(carried?.status, 'addressed', 'the remark of stage 2 is closed on stage 4')
  await amended(s, 3, 'execution')
  s.release('final')
  await committed(s)
  const ledger = s.ledger()
  for (const line of ['замечания раунда 01 собраны',
    `одобрена версия ${join(dir, 'spec-v02.md')}`, 'вложения спеки на месте',
    'архитектор: спека исправлений fix-spec-01.md, доработчик simple',
    'работа принята архитектором: доработчик 01',
    'архитектор: спека исправлений fix-spec-02.md, исполнитель',
    'работа принята архитектором: исполнитель 02']) {
    assert.ok(ledger.includes(line), `the ledger has "${line}"`)
  }
  for (const name of ['facts-01.md', 'recheck-2-01-01-worker.md', 'review-4-01-lead.md',
    'review-4-02-lead.md', 'recheck-4-02-01-worker.md']) {
    assert.ok(existsSync(join(dir, name)), `the run has ${name}`)
  }
  assert.ok(!existsSync(join(dir, 'fix-spec-03.md')), 'two specs of fixes')
  assert.equal(count(s.file('decisions.md'), 'учесть всё'), 2, 'both forms')
  for (const n of [1, 2, 3]) assert.ok(s.file('task.md').includes(amendment(n)))
  const state = s.now()
  const inTree = (name: string): string =>
    readFileSync(join(state.worktree.wtDir, name), 'utf8')
  assert.equal(inTree('README.md'), '# fixture\n\nchanged by the spec\n')
  assert.equal(inTree('added.txt'), 'a new file of the spec\n')
  assert.equal(inTree('fixed.txt'), 'fixed by the fixer\n'.repeat(2), 'both fixes')
  const agents = Object.keys(state.agents)
  const roles = agents.map((key) => key.split('/')[0]).sort()
  assert.deepEqual(roles, ['architect', 'executor', 'expert', 'fixer', 'moderator',
    'reviewer', 'reviewer', 'scout'])
  // Only the first turn of a session sees a single user message.
  const fresh = s.calls().filter((call) =>
    call.agent && call.results === '' && call.users === 1)
  const pairs = agents.map((key) => key.replace(/\/.*\//, '/').replace(/:.*$/, ''))
  assert.deepEqual(fresh.map((call) => `${call.role ?? ''}/${call.model}`).sort(),
    pairs.sort(), 'one session for each agent')
  assertSetUp(s)
}
tui(
  import.meta.url,
  'end-to-end 1: from the plan to the commit with forms and amendments',
  endToEnd
)
