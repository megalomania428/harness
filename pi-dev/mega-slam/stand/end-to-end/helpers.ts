// cspell:ignore доработчик доработчика поправлено спека
// The shared parts of the whole runs: the body of end-to-end 1 and 2 and who launches the
// run, answers its questions and amends its task – the human by the regulation session or
// the coordinator stub.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ExecutionData } from '../../src/stages/execution/executor.ts'
import {
  coordinatorAck, coordinatorAnswers, openPeer, toolResults
} from '../coordinator/helpers.ts'
import { committed, finalRules, turn } from '../execution/helpers.ts'
import {
  AMEND_HEAD, amendTask, answerQuestions, ARCH_HEAD, assertSetUp, CHECK_HEAD, FIXER_HEAD,
  launch, REMARKS_HEAD, REVIEW_HEAD, SCOUT_HEAD, SPEC_RECHECK_HEAD, type Session,
  type Web
} from '../lib/harness.ts'
import type { Rule } from '../lib/provider.ts'
export interface Side {
  rules: Rule[]
  launch: () => Promise<void>
  answer: () => Promise<void>
  amend: (text: string) => Promise<void>
}
export function human (s: Session): Side {
  return {
    rules: [],
    launch: async () => { await launch(s) },
    answer: async () => { await answerQuestions(s) },
    amend: async (text) => { await amendTask(s, text) }
  }
}
// The current session is the coordinator stub; the setup form is still confirmed in the
// regulation session, as no form goes to a coordinator.
export function coordinator (s: Web): Side {
  const top = { id: s.id, file: s.sessionPath }
  let answered = 0
  let amended = 0
  const turns = (rule: string): number =>
    s.calls().filter((call) => call.rule === rule).length
  return {
    rules: [...coordinatorAnswers(undefined, 2), ...coordinatorAck],
    launch: async () => {
      await openPeer(s)
      await s.confirmSetup()
    },
    answer: async () => {
      const wanted = ++answered
      await s.until(`answer ${String(wanted)} of the coordinator`, () =>
        turns('coord-answered') >= wanted, 300_000)
    },
    amend: async (text) => {
      const count = ++amended
      const id = `tool-amend-${String(count)}`
      const prompt = `поправь задание, раз ${String(count)}`
      s.script([
        {
          id,
          has: prompt,
          max: 1,
          tool: { name: 'mega_slam', args: { action: 'amend', text } }
        },
        { id: `${id}-done`, has: prompt, phase: 'after', text: 'поправлено' },
        ...s.rules()
      ])
      await s.prompt(top.id, prompt)
      const result = (await toolResults(s, top.file, count))[count - 1]
      assert.equal(result.isError, false, result.text)
      await s.until(`the end of the turn of ${id}`, () => turns(`${id}-done`) === 1,
        60_000)
      s.ownTurns += 2
    }
  }
}
// Every agent of the run worked in one session: only its first turn sees a single user
// message.
export function assertOneSession (s: Session): void {
  const fresh = s.calls().filter((call) =>
    call.agent && call.results === '' && call.users === 1)
  const pairs = Object.keys(s.now().agents)
    .map((key) => key.replace(/\/.*\//, '/').replace(/:.*$/, ''))
  assert.deepEqual(fresh.map((call) => `${call.role ?? ''}/${call.model}`).sort(),
    pairs.sort(), 'one session for each agent')
}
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
async function amended (
  s: Session, side: Side, n: number, stage: string
): Promise<void> {
  assert.equal(s.now().stage?.id, stage)
  await side.amend(amendment(n))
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
// end-to-end 1 and 2: /mega-slam up to the commit on the real stages in the same
// sessions, with the questions of stages 1 and 3 and an amendment on stages 1, 3 and 4.
export async function endToEnd (s: Session, side: Side = human(s)): Promise<void> {
  s.play([...side.rules, ...rules()])
  await side.launch()
  await s.held('scout', 120_000)
  await side.answer()
  await s.until('the answers of stage 1', () =>
    s.file('decisions.md').includes('учесть всё'))
  await amended(s, side, 1, 'inspection')
  s.release('scout')
  const executor = await s.held('exec', 300_000)
  const results = s.now().results
  checkSpec(s, (results.inspection as { spec: Spec }).spec, 'v01')
  checkSpec(s, results['spec-review'] as Spec, 'v02')
  const dir = s.dir()
  for (const name of ['spec-v02.md', 'spec-v02-files', 'spec-v02-replace.diff']) {
    assert.ok(executor.lastUser.includes(join(dir, name)), `the executor gets ${name}`)
  }
  await amended(s, side, 2, 'execution')
  s.release('exec')
  await side.answer()
  await s.held('final', 300_000)
  const reviewed = s.now().stage?.data as ExecutionData
  const carried = reviewed.final?.db.remarks
    .find((item) => item.id === 'review-2-01-worker.md:1')
  assert.equal(carried?.status, 'addressed', 'the remark of stage 2 is closed on stage 4')
  await amended(s, side, 3, 'execution')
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
  const roles = Object.keys(state.agents).map((key) => key.split('/')[0]).sort()
  assert.deepEqual(roles, ['architect', 'executor', 'expert', 'fixer', 'moderator',
    'reviewer', 'reviewer', 'scout'])
  assertOneSession(s)
  assertSetUp(s)
}
