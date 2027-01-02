// cspell:ignore спека спеки ревью ревьюер ревьюера ревьюеры ревьюерам академии
// cspell:ignore перепроверки перепроверку перепроверка доработчик доработчика
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { RpcError, type Completion } from '../src/core/rpc.ts'
import type { RunController } from '../src/core/run.ts'
import type { ExecutionData } from '../src/stages/execution/executor.ts'
import type { FinalData } from '../src/stages/execution/final.ts'
import { executionStage } from '../src/stages/execution/index.ts'
import { RESEARCH, type ResearchHandler } from '../src/stages/inspection/research.ts'
import type { RemarkDb } from '../src/stages/spec-review/remarks.ts'
import { git, initRepo, write } from './helpers.ts'
import { buildRun, json, validSetup, type BuiltRun } from './run-builder.ts'
// Lets the queue of the controller and the forms outside it run to rest.
async function settle (controller: RunController): Promise<void> {
  for (let round = 0; round < 30; round++) {
    await controller.idle()
    await new Promise((resolve) => setImmediate(resolve))
  }
}
const MODELS: Readonly<Record<string, string>> = {
  worker: 'fake/worker:medium', lead: 'fake/lead:high'
}
const ARCHITECT = 'architect/fake/lead:high'
const EXECUTOR = 'executor/fake/worker:medium'
const RESERVE = 'executor/fake/lead:high'
const EXPERT = 'expert/fake/lead:high'
const OLD = 'review-2-01-worker.md:1'
const CRIT_ID = 'review-4-02-lead.md:1'
function remark (severity: string, text: string): string {
  return `1. [${severity}] src/a.ts:1 – ${text}; свойство: данные не теряются; ` +
    'область: любой повтор\n'
}
// The base of stage 2 with one remark the architect rejected there.
function oldBase (): RemarkDb {
  return {
    files: ['review-2-01-worker.md'],
    remarks: [{
      id: OLD,
      author: 'worker',
      round: 1,
      raised: 'WARN',
      severity: 'WARN',
      text: 'СТАРОЕ-ЗАМЕЧАНИЕ',
      property: 'старое свойство',
      scope: 'старая область',
      status: 'rejected',
      history: [
        { kind: 'raised', source: 'review-2-01-worker.md' },
        {
          kind: 'decision',
          source: 'architect-2-01',
          decision: { id: OLD, decision: 'reject', reason: 'не нужно' }
        }
      ]
    }],
    criteria: [{ k: 1, property: 'старое свойство', scope: 'вся', sources: [OLD] }],
    deferred: []
  }
}
interface Run {
  built: BuiltRun
  controller: RunController
  wtDir: string
}
function data (run: Run): ExecutionData {
  return run.controller.snapshot.stage?.data as ExecutionData
}
function final (run: Run): FinalData {
  const found = data(run).final
  if (found === undefined) throw new Error('no final review')
  return found
}
async function ledger (run: Run): Promise<string> {
  return await readFile(join(run.built.runDir, 'ledger.md'), 'utf8')
}
function working (run: Run, key: string): boolean {
  return run.built.state.agents[key]?.pending !== undefined
}
async function reply (
  run: Run, key: string, value: unknown, extra: Partial<Completion> = {}
): Promise<void> {
  const runId = run.built.state.agents[key]?.pending?.runId
  assert.ok(runId !== undefined, `${key} has a request out`)
  const text = typeof value === 'string' ? value : json(value)
  run.built.subagents.complete(runId, text, extra)
  await settle(run.controller)
}
async function fail (run: Run, key: string): Promise<void> {
  for (let turn = 0; turn < 3; turn++) await reply(run, key, 'failed', { success: false })
}
function lastText (run: Run): string {
  return run.built.subagents.calls.at(-1)?.text ?? ''
}
// A report and a log the report check accepts, after a change of the tree.
async function execute (run: Run, n: string, key = EXECUTOR): Promise<void> {
  const dir = run.built.runDir
  await write(join(run.wtDir, `change-${n}.txt`), `change ${n}\n`)
  const report = join(dir, `report-executor-${n}.md`)
  await write(report, `# Отчёт\n- logs-executor-${n}/01-test.log\n`)
  await write(join(dir, `logs-executor-${n}`, '01-test.log'),
    'host /wt npm test\nok\nrc=0\n')
  await reply(run, key, { status: 'DONE', summary: 'done', report_path: report })
}
async function acceptWork (run: Run): Promise<void> {
  await reply(run, ARCHITECT, { result: 'accept' })
}
// A run whose first executor run the architect accepted: round 01 is out.
async function start (
  expertNames: string[] = ['lead'], runRel = 'owner/repo/20990101-01-test',
  prepare: (runDir: string, wtDir: string) => Promise<void> = async () => {}
): Promise<Run> {
  const setup = validSetup()
  const expert = expertNames.map((name) => ({
    id: `fake/${name}`, thinking: MODELS[name].split(':')[1]
  }))
  const built = await buildRun({
    runRel,
    stage: { id: 'execution', data: {} },
    setup: { ...setup, models: { ...setup.models, expert } },
    worktree: true,
    spec: { version: 1, text: '# Спека\n', approved: true },
    results: { 'spec-review': { db: oldBase() } }
  })
  const wtDir = built.state.worktree?.wtDir ?? ''
  await initRepo(wtDir)
  if (built.state.worktree !== undefined) {
    git(wtDir, 'checkout', '-q', '-b', built.state.worktree.branch)
    built.state.worktree.head = git(wtDir, 'rev-parse', 'HEAD')
  }
  await prepare(built.runDir, wtDir)
  const controller = built.controller({ execution: executionStage })
  controller.start()
  const run = { built, controller, wtDir }
  await controller.begin(built.spec, 'execution')
  await settle(controller)
  await execute(run, '01')
  await acceptWork(run)
  return run
}
// The member of the round writes its plan and remarks file.
async function member (
  run: Run, role: string, name: string, body: string
): Promise<void> {
  const found = final(run).reviewers.find((item) => item.name === name)
  assert.ok(found !== undefined, `${role} ${name} is in the round`)
  await write(found.plan, '# План\n')
  await write(found.review, body)
  const verdict = body.split('\n')[0]
  await reply(run, `${role}/${MODELS[name]}`, { verdict, path: found.review })
}
const APPROVED = 'APPROVED\nПроверено.\n'
async function approve (run: Run): Promise<void> {
  await member(run, 'reviewer', 'worker', APPROVED)
  await member(run, 'reviewer', 'lead', APPROVED)
}
// Both reviewers approve and the only expert has one remark.
async function academy (severity: string): Promise<Run> {
  const run = await start()
  await approve(run)
  const verdict = severity === 'INFO' ? 'APPROVED' : 'REVISE'
  const head = severity === 'INFO' ? 'APPROVED\nПроверено.' : verdict
  await member(run, 'expert', 'lead', `${head}\n${remark(severity, 'дыра')}`)
  return run
}
function accept (id: string): object {
  return {
    id,
    decision: 'accept',
    reason: 'верно',
    property: 'данные не теряются',
    scope: 'любой повтор'
  }
}
function reject (id: string): object {
  return { id, decision: 'reject', reason: 'повтор невозможен' }
}
async function architect (
  run: Run, decisions: object[], next: object = { action: 'none' }
): Promise<void> {
  await reply(run, ARCHITECT, { decisions, next })
}
async function fixOrder (run: Run): Promise<{ action: string, fix_spec_path: string }> {
  const n = (data(run).check?.fixes ?? 0) + 1
  const path = join(run.built.runDir, `fix-spec-0${String(n)}.md`)
  await write(path, '# Спека исправлений\n')
  return { action: 'fix', fix_spec_path: path }
}
// The architect orders the fix of the remarks and accepts the run of the executor.
async function fix (run: Run, decisions: object[], n: string): Promise<void> {
  await architect(run, decisions, await fixOrder(run))
  await execute(run, n)
  await acceptWork(run)
}
function members (run: Run): Array<{ name: string, path: string, expert?: true }> {
  return (final(run).cycle.batch?.members ?? []).filter((item) =>
    item.state === 'working')
}
// Every working recheck marks its remarks.
async function recheck (run: Run, mark: string): Promise<void> {
  for (const item of final(run).cycle.batch?.members ?? []) {
    if (item.state !== 'working') continue
    await write(item.path, item.ids.map((id) => `${id} ${mark}\n`).join(''))
    const role = item.expert === true ? 'expert' : 'reviewer'
    await reply(run, `${role}/${item.model}`, { path: item.path })
  }
}
async function consultation (run: Run): Promise<void> {
  const voices = final(run).cycle.consult?.consultation.voices ?? []
  assert.equal(voices.length, 2, 'both reviewers are consulted')
  for (const voice of voices) {
    await write(voice.path, 'довод\n')
    await reply(run, `reviewer/${voice.model}`, { path: voice.path })
  }
}
function status (run: Run, id: string): string | undefined {
  return final(run).db.remarks.find((item) => item.id === id)?.status
}
async function assignmentsOf (run: Run, prefix: string): Promise<string[]> {
  return (await readdir(run.built.runDir)).filter((name) => name.startsWith(prefix))
}
async function amend (run: Run, action: object): Promise<void> {
  await run.controller.amend('task', 'поправка')
  await settle(run.controller)
  await reply(run, ARCHITECT, action)
}
async function writeQuestions (path: string): Promise<void> {
  const questions = [{
    id: 'q1', question: 'Как быть?', options: [{ value: 'a', label: 'A' }]
  }]
  await write(path, `# Вопросы\n\n\`\`\`json\n${JSON.stringify({ questions })}\n\`\`\`\n`)
}
void test('accept starts the final review on the closed base of stage 2', async () => {
  const run = await start()
  const review = final(run)
  assert.equal(data(run).step, 'final')
  assert.equal(review.step, 'review')
  assert.deepEqual(review.reviewers.map((item) => item.purpose),
    ['execution:final:01:worker', 'execution:final:01:lead'])
  assert.equal(review.reviewers[0].review,
    join(run.built.runDir, 'review-4-01-worker.md'))
  assert.equal((await assignmentsOf(run, 'assignment-reviewer-4-')).length, 2)
  assert.ok(lastText(run).includes(join(run.built.runDir, 'diff-01.patch')))
  assert.ok(lastText(run).includes(join(run.built.runDir, 'report-executor-01.md')))
  assert.equal(status(run, OLD), 'settled')
  await member(run, 'reviewer', 'worker', `REVISE\n${remark('WARN', 'новое')}`)
  await member(run, 'reviewer', 'lead', APPROVED)
  const id = 'review-4-01-worker.md:1'
  const remarks = await readFile(join(run.built.runDir, 'remarks-4-01.md'), 'utf8')
  assert.ok(remarks.includes(id))
  assert.ok(!remarks.includes('СТАРОЕ-ЗАМЕЧАНИЕ'))
  const valve = 'src/a.ts, дыра, запуски 01 и 02'
  await architect(run, [{ ...accept(id), severity: 'CRIT' }],
    { ...await fixOrder(run), valve })
  const events = await ledger(run)
  assert.match(events, /тяжесть WARN → CRIT\).*; причина: верно/)
  assert.ok(events.includes(`клапан – ${valve}`))
  assert.equal(final(run).db.remarks.find((item) => item.id === id)?.criterion, 2)
  assert.equal(status(run, OLD), 'settled')
  run.controller.close()
})
void test('the final review gets the contract files of the run', async () => {
  const names = ['task.md', 'decisions.md', 'autonomous-decisions.md', 'criteria.md',
    'deferred.md']
  const run = await start(undefined, undefined, async (runDir) => {
    for (const name of names) await write(join(runDir, name), 'текст\n')
  })
  for (const name of names) {
    assert.ok(lastText(run).includes(`\`${join(run.built.runDir, name)}\``), name)
  }
  run.controller.close()
})
void test('the academy asks every expert before the first answer', async () => {
  const run = await start(['worker', 'lead'])
  await approve(run)
  assert.deepEqual(final(run).reviewers.map((item) => item.purpose),
    ['execution:final-expert:02:worker', 'execution:final-expert:02:lead'])
  for (const name of ['worker', 'lead']) {
    assert.ok(working(run, `expert/${MODELS[name]}`), name)
  }
  run.controller.close()
})
void test('the academy follows the quorum of the reviewers in files of its own',
  async () => {
    const run = await start()
    await approve(run)
    const review = final(run)
    assert.equal(review.academy, 'working')
    assert.equal(review.round, 2)
    assert.deepEqual(review.reviewers.map((item) => item.purpose),
      ['execution:final-expert:02:lead'])
    assert.equal(review.bench?.length, 2)
    assert.ok(lastText(run).includes('Академия: проверка итога'))
    assert.ok(lastText(run).includes(
      join(run.built.runDir, 'plan-expert-4-02-lead.md')))
    const reviewer = run.built.subagents.calls
      .find((call) => call.text.includes('# Финальное ревью'))?.text ?? ''
    const files = (text: string): string | undefined =>
      /Файлы для проверки[^:]*: (.*)\. Остальные/.exec(text)?.[1]
    assert.ok(lastText(run).includes(
      `весь diff от \`T0\` – \`${join(run.built.runDir, 'diff-01.patch')}\``))
    assert.ok(files(reviewer) !== undefined)
    assert.equal(files(lastText(run)), files(reviewer))
    await member(run, 'expert', 'lead', `REVISE\n${remark('CRIT', 'дыра')}`)
    const collected = final(run)
    assert.equal(collected.academy, 'done')
    assert.deepEqual(collected.experts?.map((item) => item.name), ['lead'])
    assert.deepEqual(collected.reviewers.map((item) => item.name), ['worker', 'lead'])
    assert.equal(collected.db.remarks.find((item) => item.id === CRIT_ID)?.author,
      'expert/lead')
    assert.ok((await ledger(run)).includes('(1 файлов замечаний, открытых 1)'))
    run.controller.close()
  })
void test('a fixed CRIT of the academy gets one recheck by its expert', async () => {
  const run = await academy('CRIT')
  await architect(run, [accept(CRIT_ID)], await fixOrder(run))
  assert.equal(data(run).step, 'executor')
  assert.equal(final(run).step, 'fixing')
  const call = run.built.subagents.calls.at(-1)
  assert.equal(call?.method, 'resume', 'the session of the executor goes on')
  assert.ok(call?.text.includes('Исполнитель: исправления после финального ревью'))
  assert.ok(call?.text.includes(join(run.built.runDir, 'fix-spec-01.md')))
  assert.ok(call?.text.includes(join(run.built.runDir, 'report-executor-02.md')))
  assert.equal((await assignmentsOf(run, 'assignment-executor-4-')).length, 1)
  await execute(run, '02')
  await acceptWork(run)
  const [own] = members(run)
  assert.equal(own.expert, true)
  assert.equal(own.name, 'lead')
  assert.ok(lastText(run).includes('Академия: перепроверка'))
  assert.ok(lastText(run).includes(
    join(run.built.runDir, 'diff-02-from-01.patch')))
  assert.ok((await ledger(run)).includes(`эксперт lead – ${CRIT_ID}`))
  await recheck(run, 'ADDRESSED')
  assert.equal(data(run).step, 'full-check')
  assert.deepEqual(data(run).approved, {
    snapshot: data(run).run.snapshot,
    diff: join(run.built.runDir, 'diff-02.patch')
  })
  assert.ok((await ledger(run)).includes(
    `финальное ревью пройдено: снимок ${data(run).run.snapshot ?? ''}, ` +
    'diff-02.patch, полная проверка – нет'))
  assert.equal(run.controller.snapshot.phase, 'stage')
  run.controller.close()
})
void test('NOT ADDRESSED of the expert leads to a full round without the academy',
  async () => {
    const run = await academy('CRIT')
    await fix(run, [accept(CRIT_ID)], '02')
    await recheck(run, 'NOT ADDRESSED – не исправлено')
    assert.equal(data(run).step, 'final')
    assert.equal(final(run).step, 'architect')
    const experts = await assignmentsOf(run, 'assignment-expert-4-')
    await fix(run, [accept(CRIT_ID)], '03')
    assert.equal(final(run).step, 'review')
    assert.equal(final(run).round, 3)
    assert.deepEqual(final(run).reviewers.map((item) => item.purpose),
      ['execution:final:03:worker', 'execution:final:03:lead'])
    assert.ok(lastText(run).includes('Повторное финальное ревью'))
    assert.deepEqual(await assignmentsOf(run, 'assignment-expert-4-'), experts)
    assert.equal(final(run).versions.length, 3)
    assert.equal(data(run).check?.fixes, 2)
    for (const name of ['worker', 'lead']) {
      await member(run, 'reviewer', name, `${APPROVED}${CRIT_ID} ADDRESSED – да\n`)
    }
    assert.equal(data(run).step, 'full-check')
    assert.equal(final(run).round, 3)
    run.controller.close()
  })
void test('a fixed WARN of the academy goes to a reviewer', async () => {
  const run = await academy('WARN')
  await fix(run, [accept(CRIT_ID)], '02')
  const [own] = members(run)
  assert.equal(own.expert, undefined)
  assert.equal(own.name, 'worker')
  assert.ok((await ledger(run)).includes(`worker вместо эксперта – ${CRIT_ID}`))
  await recheck(run, 'ADDRESSED')
  assert.equal(data(run).step, 'full-check')
  run.controller.close()
})
void test('a rejected INFO of the academy holds nothing', async () => {
  const run = await academy('INFO')
  await architect(run, [reject(CRIT_ID)])
  assert.equal(data(run).step, 'full-check')
  assert.equal(final(run).cycle.consults, 0)
  run.controller.close()
})
void test('an accepted INFO of the academy needs no recheck', async () => {
  const run = await academy('INFO')
  await fix(run, [accept(CRIT_ID)], '02')
  assert.deepEqual(members(run), [])
  assert.equal(data(run).step, 'full-check')
  run.controller.close()
})
// The architect rejects the CRIT of the academy and confirms it after the reviewers
// argued.
async function confirmed (run: Run): Promise<void> {
  await architect(run, [reject(CRIT_ID)])
  assert.equal(final(run).step, 'consult')
  assert.ok((await ledger(run)).includes('Отклонено замечание академии.'))
  await consultation(run)
  await architect(run, [reject(CRIT_ID)])
}
void test('a rejected CRIT of the academy is consulted and answered by its expert',
  async () => {
    const run = await academy('CRIT')
    await confirmed(run)
    assert.equal(status(run, CRIT_ID), 'rejected')
    assert.equal(final(run).step, 'recheck')
    assert.equal(members(run)[0].expert, true)
    await recheck(run, 'ADDRESSED')
    assert.equal(status(run, CRIT_ID), 'settled')
    assert.equal(data(run).step, 'full-check')
    run.controller.close()
  })
void test('an expert failed on the recheck of a fixed CRIT leads to a full round',
  async () => {
    const run = await academy('CRIT')
    await fix(run, [accept(CRIT_ID)], '02')
    await fail(run, EXPERT)
    assert.equal(run.controller.snapshot.paused, undefined)
    assert.equal(final(run).step, 'review')
    assert.equal(final(run).round, 3)
    assert.equal(final(run).experts?.[0].state, 'failed')
    assert.deepEqual(final(run).cycle.gone, [])
    assert.equal(final(run).cycle.expertChecks, undefined)
    run.controller.close()
  })
void test('a reviewer takes the rejected CRIT of a failed expert', async () => {
  const run = await academy('CRIT')
  await confirmed(run)
  await fail(run, EXPERT)
  assert.equal(status(run, CRIT_ID), 'rejected')
  assert.equal(members(run)[0].expert, undefined)
  await recheck(run, 'DISPUTED – всё же возможен')
  assert.equal(final(run).step, 'architect')
  await architect(run, [reject(CRIT_ID)])
  assert.equal(status(run, CRIT_ID), 'settled')
  assert.equal(data(run).step, 'full-check')
  assert.equal(final(run).cycle.consults, 1)
  run.controller.close()
})
void test('a mark before the rejection is no answer to it', async () => {
  const run = await academy('CRIT')
  await fix(run, [accept(CRIT_ID)], '02')
  await recheck(run, 'NOT ADDRESSED – не исправлено')
  await confirmed(run)
  assert.equal(status(run, CRIT_ID), 'rejected')
  assert.equal(final(run).step, 'recheck')
  assert.equal(members(run)[0].expert, undefined)
  await recheck(run, 'ADDRESSED')
  assert.equal(status(run, CRIT_ID), 'settled')
  assert.equal(data(run).step, 'full-check')
  run.controller.close()
})
void test('a refused recheck file goes back to the expert as the expert', async () => {
  const run = await academy('CRIT')
  await fix(run, [accept(CRIT_ID)], '02')
  const [own] = members(run)
  await reply(run, EXPERT, { path: own.path })
  const back = run.built.subagents.calls.at(-1)
  assert.equal(back?.id.startsWith('session-'), true)
  assert.ok(back?.text.includes('Регламент вернул ответ'))
  assert.ok(back?.text.includes('Академия: перепроверка'))
  assert.ok(working(run, EXPERT))
  assert.equal(final(run).cycle.expertChecks, undefined)
  await recheck(run, 'ADDRESSED')
  assert.deepEqual(final(run).cycle.expertChecks, [CRIT_ID])
  run.controller.close()
})
void test('a declined recheck or a pi-subagents error keeps the expert', async () => {
  for (const code of ['error', 'timeout'] as const) {
    const run = await academy('CRIT')
    await architect(run, [accept(CRIT_ID)], await fixOrder(run))
    await execute(run, '02')
    // Only a first launch of unknown outcome asks the human, who may decline it.
    if (code === 'timeout') run.built.state.agents[EXPERT].sessionKey = undefined
    run.built.subagents.failNext = new RpcError(code, 'pi-subagents did not answer')
    await acceptWork(run)
    if (code === 'timeout') {
      await run.controller.resume()
      await settle(run.controller)
      run.built.ui.script.push('2. Не запускать')
      await run.controller.showPrompts()
      await settle(run.controller)
    }
    assert.notEqual(run.controller.snapshot.paused, undefined, code)
    assert.ok((await ledger(run)).includes('это не отказ эксперта'), code)
    assert.equal(final(run).cycle.expertChecks, undefined, code)
    assert.equal(final(run).experts?.[0].state, 'done', code)
    await run.controller.resume()
    await settle(run.controller)
    if (code === 'timeout') {
      run.built.ui.script.push('1. Запустить заново')
      await run.controller.showPrompts()
      await settle(run.controller)
    }
    assert.ok(lastText(run).includes('Академия: перепроверка'), code)
    await recheck(run, 'ADDRESSED')
    assert.equal(data(run).step, 'full-check', code)
    run.controller.close()
  }
})
void test('fix needs every decision and waits for the open questions', async () => {
  const real = RESEARCH.inspect
  const instant: ResearchHandler = {
    start: async () => ({ kind: 'done', event: 'Отчёты готовы.' }),
    onAnswer: async () => ({ kind: 'done', event: 'Отчёты готовы.' })
  }
  RESEARCH.inspect = instant
  try {
    const run = await academy('CRIT')
    const launched = (): number => (data(run).executorRuns)
    await architect(run, [], await fixOrder(run))
    assert.equal(launched(), 1)
    assert.ok(lastText(run).includes(`нет решения по ${CRIT_ID}`))
    const inquiry = join(run.built.runDir, 'inquiry-4-02.md')
    const questions = join(run.built.runDir, 'ask-4-02.md')
    await write(inquiry, '# Вопросы к инспекции\n')
    await writeQuestions(questions)
    await architect(run, [accept(CRIT_ID)], {
      action: 'inspect', mode: 'all', inquiry_path: inquiry, questions_path: questions
    })
    await architect(run, [accept(CRIT_ID)], await fixOrder(run))
    assert.equal(launched(), 1)
    assert.equal(final(run).step, 'waiting')
    run.built.ui.script.push('1. A')
    await run.controller.showPrompts()
    await settle(run.controller)
    await architect(run, [accept(CRIT_ID)], await fixOrder(run))
    assert.equal(launched(), 2)
    run.controller.close()
  } finally {
    RESEARCH.inspect = real
  }
})
void test('the consultation of the architect goes to the reviewers', async () => {
  const run = await academy('CRIT')
  const question = join(run.built.runDir, 'consult-4-01.md')
  await write(question, '# Вопрос\n')
  await architect(run, [], { action: 'consult', question_path: question })
  assert.equal(final(run).step, 'research')
  assert.ok(lastText(run).includes(question))
  assert.ok(lastText(run).includes(join(run.built.runDir, 'diff-01.patch')))
  for (const name of ['worker', 'lead']) {
    const path = join(run.built.runDir, `consult-4-01-${name}.md`)
    await write(path, 'довод\n')
    await reply(run, `reviewer/${MODELS[name]}`, { path })
  }
  assert.equal(final(run).step, 'architect')
  assert.ok(lastText(run).includes('Итог – консультация 01'))
  run.controller.close()
})
void test('a bundle left by a failed handler is written again', async () => {
  const run = await academy('CRIT')
  await architect(run, [accept(CRIT_ID)], await fixOrder(run))
  await execute(run, '02')
  const bundle = join(run.built.runDir, 'diff-02-from-01.patch')
  await write(bundle, 'ОСТАТОК-СБОЯ\n')
  await acceptWork(run)
  const text = await readFile(bundle, 'utf8')
  assert.ok(text.includes('change-02.txt') && !text.includes('change-01.txt'))
  assert.ok(!text.includes('ОСТАТОК-СБОЯ'))
  assert.equal(final(run).versions.length, 2)
  run.controller.close()
})
void test('stop during the fixes holds the commit until the next amendment',
  async () => {
    const run = await academy('CRIT')
    await architect(run, [accept(CRIT_ID)], await fixOrder(run))
    await amend(run, { action: 'stop', reason: 'стоп' })
    assert.equal(final(run).cycle.stopped, true)
    await reply(run, EXECUTOR, '', { success: false, interrupted: true })
    await acceptWork(run)
    await recheck(run, 'ADDRESSED')
    assert.equal(data(run).step, 'final')
    assert.equal(final(run).step, 'approved')
    assert.equal(data(run).approved, undefined)
    await amend(run, { action: 'none', reason: 'дальше' })
    assert.equal(data(run).step, 'full-check')
    run.controller.close()
  })
void test('the only expert: a failure pauses, BLOCKED offers no exclusion', async () => {
  const failed = await start()
  await approve(failed)
  await fail(failed, EXPERT)
  assert.notEqual(failed.controller.snapshot.paused, undefined)
  assert.ok((await ledger(failed)).includes('экспертов раунда не осталось'))
  await failed.controller.resume()
  await settle(failed.controller)
  assert.ok(working(failed, EXPERT))
  failed.controller.close()
  const blocked = await start()
  await approve(blocked)
  const offered: string[][] = []
  const ui = blocked.built.ui.context.ui
  ui.select = async (_title: string, items: string[]) => {
    offered.push(items)
    return undefined
  }
  await member(blocked, 'expert', 'lead', 'BLOCKED\nНет фактов.\n')
  await blocked.controller.showPrompts()
  await settle(blocked.controller)
  assert.deepEqual(offered[0], ['Повторить этим экспертом', 'Отложить'])
  blocked.controller.close()
})
void test('an amendment during a round: executor, decisions, then a full round',
  async () => {
    const run = await start()
    await amend(run, await fixOrder(run))
    assert.equal(final(run).queued.length, 1)
    await member(run, 'reviewer', 'worker', `REVISE\n${remark('WARN', 'новое')}`)
    assert.equal(data(run).executorRuns, 1)
    await member(run, 'reviewer', 'lead', APPROVED)
    assert.equal(data(run).step, 'executor')
    assert.equal(final(run).order?.amend, true)
    await execute(run, '02')
    await acceptWork(run)
    assert.equal(final(run).step, 'architect')
    await fix(run, [accept('review-4-01-worker.md:1')], '03')
    assert.equal(final(run).step, 'review')
    assert.equal(final(run).round, 2)
    assert.equal(final(run).academy, undefined)
    assert.equal(data(run).check?.fixes, 2)
    run.controller.close()
  })
// A run that passed the review without a remark and the full check after it: the
// moderator writes the message of the commit.
async function reviewed (): Promise<Run> {
  const run = await start()
  await approve(run)
  await member(run, 'expert', 'lead', APPROVED)
  assert.equal(data(run).step, 'full-check')
  const report = join(run.built.runDir, 'report-executor-02.md')
  await write(report, '# Отчёт\n')
  await write(join(run.built.runDir, 'logs-executor-02', '01-full-check.log'),
    `host /wt check\ntree=${data(run).run.snapshot ?? ''}\nrc=0\n`)
  await reply(run, EXECUTOR, { status: 'DONE', summary: 'done', report_path: report })
  assert.equal(data(run).step, 'committing')
  return run
}
void test('an amendment after the review: executor, a full round, no academy again',
  async () => {
    const run = await reviewed()
    await amend(run, await fixOrder(run))
    assert.equal(data(run).step, 'executor')
    assert.equal(data(run).approved, undefined)
    await execute(run, '03')
    await acceptWork(run)
    assert.equal(final(run).step, 'review')
    assert.equal(final(run).round, 3)
    await approve(run)
    assert.equal(data(run).step, 'full-check')
    assert.equal((await assignmentsOf(run, 'assignment-expert-4-')).length, 1)
    run.controller.close()
  })
void test('a new spec has no place in the final review', async () => {
  const run = await reviewed()
  const spec = run.built.spec
  await amend(run, { action: 'spec', spec_path: spec?.path, sha256: spec?.sha256 })
  assert.equal(final(run).step, 'architect')
  assert.ok(lastText(run).includes('Новая версия спеки в финальном ревью неприменима'))
  await architect(run, [])
  assert.equal(data(run).step, 'committing')
  run.controller.close()
})
void test('an amendment during the fixes waits for the accept of the work', async () => {
  const run = await academy('CRIT')
  await architect(run, [accept(CRIT_ID)], await fixOrder(run))
  await amend(run, await fixOrder(run))
  assert.equal(final(run).queued.length, 1)
  assert.equal(data(run).check?.queued, undefined)
  assert.equal(final(run).step, 'fixing')
  await execute(run, '02')
  assert.ok(lastText(run).includes('пойдёт исполнителю после принятия текущей работы'))
  await acceptWork(run)
  assert.equal(data(run).step, 'executor')
  assert.equal(data(run).run.executor, true)
  assert.equal(data(run).run.fix?.path, join(run.built.runDir, 'fix-spec-02.md'))
  assert.equal(data(run).check?.fixerRuns, 0)
  await execute(run, '03')
  await acceptWork(run)
  assert.equal(final(run).step, 'review')
  assert.equal(final(run).round, 3)
  run.controller.close()
})
void test('stop during a round keeps the review from its end', async () => {
  const run = await start()
  await amend(run, { action: 'stop', reason: 'стоп' })
  await approve(run)
  assert.equal(final(run).step, 'approved')
  assert.equal(final(run).academy, undefined)
  await amend(run, { action: 'none', reason: 'дальше' })
  assert.equal(final(run).academy, 'working')
  await member(run, 'expert', 'lead', APPROVED)
  assert.equal(data(run).step, 'full-check')
  run.controller.close()
})
void test('the limit asks before the academy; a spec of fixes counts anew', async () => {
  const run = await start()
  await member(run, 'reviewer', 'worker', APPROVED)
  final(run).cycle.steps = final(run).cycle.limit
  await member(run, 'reviewer', 'lead', APPROVED)
  assert.equal(final(run).step, 'limit')
  assert.equal(final(run).cycle.asked, 'limit-4-33')
  const questions = await assignmentsOf(run, 'questions-')
  const asked = await readFile(join(run.built.runDir, questions[0]), 'utf8')
  assert.ok(asked.includes('впереди проход академии'))
  assert.ok((await ledger(run)).includes('нет, кворум редакции есть'))
  run.built.ui.script.push('1. Продолжить – ещё 33 раунда')
  await run.controller.showPrompts()
  await settle(run.controller)
  assert.equal(final(run).academy, 'working')
  await member(run, 'expert', 'lead', `REVISE\n${remark('CRIT', 'дыра')}`)
  const check = data(run).check
  assert.ok(check !== undefined)
  check.rounds = 5
  await architect(run, [accept(CRIT_ID)], await fixOrder(run))
  assert.equal(data(run).check?.rounds, 0)
  run.controller.close()
})
void test('a failed executor of a spec of fixes leaves it to the next model',
  async () => {
    const run = await academy('CRIT')
    await architect(run, [accept(CRIT_ID)], await fixOrder(run))
    await fail(run, EXECUTOR)
    assert.ok(working(run, RESERVE))
    const text = lastText(run)
    assert.ok(text.includes('Исполнитель: исправления после финального ревью'))
    assert.ok(text.includes(join(run.built.runDir, 'fix-spec-01.md')))
    assert.ok(text.includes(join(run.built.runDir, 'report-executor-03.md')))
    assert.equal(data(run).run.executor, true)
    assert.ok(existsSync(join(run.built.runDir, 'logs-executor-03')))
    await execute(run, '03', RESERVE)
    await acceptWork(run)
    assert.equal(members(run)[0].expert, true)
    run.controller.close()
  })
void test('a spec of fixes does not wait for the answers to the architect', async () => {
  const run = await academy('CRIT')
  const question = join(run.built.runDir, 'consult-4-01.md')
  await write(question, '# Вопрос\n')
  await architect(run, [], { action: 'consult', question_path: question })
  await amend(run, await fixOrder(run))
  assert.equal(final(run).step, 'research')
  for (const name of ['worker', 'lead']) {
    const path = join(run.built.runDir, `consult-4-01-${name}.md`)
    await write(path, 'довод\n')
    await reply(run, `reviewer/${MODELS[name]}`, { path })
  }
  const questions = join(run.built.runDir, 'ask-4-02.md')
  await writeQuestions(questions)
  await architect(run, [accept(CRIT_ID)], { action: 'ask', questions_path: questions })
  assert.equal(data(run).step, 'executor')
  assert.equal(data(run).run.executor, true)
  assert.equal(final(run).order?.amend, true)
  assert.deepEqual(final(run).architect.open, ['ask-4-02'])
  assert.equal(status(run, CRIT_ID), 'accepted')
  const launched = run.built.subagents.calls.length
  run.built.ui.script.push('1. A')
  await run.controller.showPrompts()
  await settle(run.controller)
  assert.deepEqual(final(run).architect.open, [])
  assert.equal(final(run).step, 'fixing')
  assert.equal(run.built.subagents.calls.length, launched)
  await execute(run, '02')
  await acceptWork(run)
  assert.equal(final(run).step, 'architect')
  assert.ok(lastText(run).includes('Пришли ответы пользователя на вопросы ask-4-02.md'))
  await fix(run, [accept(CRIT_ID)], '03')
  assert.equal(final(run).step, 'review')
  assert.equal(final(run).round, 3)
  run.controller.close()
})
void test('a refusal at the limit hands the queue to the executor', async () => {
  const run = await start()
  await member(run, 'reviewer', 'worker', APPROVED)
  final(run).cycle.steps = final(run).cycle.limit
  await member(run, 'reviewer', 'lead', APPROVED)
  run.built.ui.script.push('2. Не продолжать: цикл ждёт')
  await run.controller.showPrompts()
  await settle(run.controller)
  assert.equal(final(run).step, 'limit')
  assert.equal(data(run).executorRuns, 1)
  await amend(run, await fixOrder(run))
  assert.equal(data(run).step, 'executor')
  assert.equal(final(run).order?.amend, true)
  await execute(run, '02')
  await acceptWork(run)
  assert.equal(final(run).step, 'limit')
  assert.equal(final(run).cycle.asked, 'limit-4-33-02')
  run.controller.close()
})
void test('a spec of fixes does not wait for the question of the limit', async () => {
  const run = await start()
  await member(run, 'reviewer', 'worker', APPROVED)
  final(run).cycle.steps = final(run).cycle.limit
  await member(run, 'reviewer', 'lead', APPROVED)
  await amend(run, await fixOrder(run))
  assert.equal(data(run).step, 'executor')
  assert.equal(final(run).cycle.asked, undefined)
  run.built.ui.script.push('1. Продолжить – ещё 33 раунда')
  await run.controller.showPrompts()
  await settle(run.controller)
  assert.ok((await ledger(run)).includes('ответ на снятый вопрос лимита limit-4-33'))
  assert.equal(final(run).step, 'fixing')
  assert.equal(final(run).cycle.limit, 33)
  await execute(run, '02')
  await acceptWork(run)
  assert.equal(final(run).step, 'limit')
  assert.equal(final(run).cycle.asked, 'limit-4-33-02')
  run.controller.close()
})
// The form the architect stands at: its refused answers, an action without a handler or
// one all the scouts of which failed.
async function toForm (run: Run, form: string): Promise<void> {
  if (form === 'rejected') {
    for (let turn = 0; turn < 4; turn++) await architect(run, [])
    return
  }
  const inquiry = join(run.built.runDir, 'inquiry-4-01.md')
  await write(inquiry, '# Вопросы к инспекции\n')
  const real = RESEARCH.inspect
  const stalled: ResearchHandler = {
    start: async () => ({ kind: 'stalled', reason: 'отказ' }),
    onAnswer: async () => ({ kind: 'stalled', reason: 'отказ' })
  }
  if (form === 'missing') delete RESEARCH.inspect
  else RESEARCH.inspect = stalled
  try {
    await architect(run, [accept(CRIT_ID)],
      { action: 'inspect', mode: 'all', inquiry_path: inquiry })
  } finally {
    RESEARCH.inspect = real
  }
}
for (const form of ['rejected', 'missing', 'stalled']) {
  const name = `a spec of fixes does not wait for the ${form} form of the architect`
  void test(name, async () => {
    const run = await academy('CRIT')
    await toForm(run, form)
    assert.equal(final(run).step, form)
    await amend(run, await fixOrder(run))
    assert.equal(data(run).step, 'executor')
    assert.equal(data(run).run.executor, true)
    await run.controller.showPrompts()
    await settle(run.controller)
    assert.deepEqual(run.controller.snapshot.prompts, [])
    assert.equal(final(run).step, 'fixing')
    await execute(run, '02')
    await acceptWork(run)
    assert.equal(final(run).step, 'architect')
    assert.equal(final(run).architect.rejected, 0)
    await fix(run, [accept(CRIT_ID)], '03')
    assert.equal(final(run).step, 'review')
    assert.equal(final(run).round, 3)
    run.controller.close()
  })
}
// The limit question, then a spec of fixes that takes it down and a second question at
// the same count of rounds; the form of the first one may still be answered.
async function askedTwice (): Promise<Run> {
  const run = await start()
  await member(run, 'reviewer', 'worker', APPROVED)
  final(run).cycle.steps = final(run).cycle.limit
  await member(run, 'reviewer', 'lead', APPROVED)
  assert.equal(final(run).cycle.asked, 'limit-4-33')
  await amend(run, await fixOrder(run))
  await execute(run, '02')
  await acceptWork(run)
  assert.equal(final(run).cycle.asked, 'limit-4-33-02')
  return run
}
void test('an answer to a limit question taken down leaves the next one open',
  async () => {
    const run = await askedTwice()
    run.built.ui.script.push('1. Продолжить – ещё 33 раунда')
    await run.controller.showPrompts()
    await settle(run.controller)
    assert.ok((await ledger(run)).includes('ответ на снятый вопрос лимита limit-4-33 '))
    assert.equal(final(run).step, 'limit')
    assert.equal(final(run).cycle.limit, 33)
    assert.equal(final(run).cycle.asked, 'limit-4-33-02')
    run.built.ui.script.push('1. Продолжить – ещё 33 раунда')
    await run.controller.showPrompts()
    await settle(run.controller)
    assert.equal(final(run).cycle.limit, 66)
    run.controller.close()
  })
void test('each repeat of the limit question has a tag of its own', async () => {
  const run = await askedTwice()
  // The old form stays put off, the new one is refused.
  run.built.ui.script.push(undefined, '2. Не продолжать: цикл ждёт')
  await run.controller.showPrompts()
  await settle(run.controller)
  assert.equal(final(run).cycle.asked, undefined)
  await amend(run, { action: 'none', reason: 'дальше' })
  assert.equal(final(run).cycle.asked, 'limit-4-33-03')
  run.built.ui.script.push('1. Продолжить – ещё 33 раунда')
  await run.controller.showPrompts()
  await settle(run.controller)
  assert.equal(final(run).step, 'limit')
  assert.equal(final(run).cycle.limit, 33)
  run.controller.close()
})
function passes (text: string): number {
  return text.split('финальное ревью пройдено').length - 1
}
void test('none after the review changes nothing', async () => {
  const run = await reviewed()
  const approved = data(run).approved
  const launched = run.built.subagents.calls.length
  await amend(run, { action: 'none', reason: 'дальше' })
  assert.equal(data(run).step, 'committing')
  assert.deepEqual(data(run).approved, approved)
  assert.equal(passes(await ledger(run)), 1)
  // The only new request is the turn of the amendment itself.
  assert.equal(run.built.subagents.calls.length, launched + 1)
  run.controller.close()
})
void test('stop after the review holds the commit until none lets it go on', async () => {
  const run = await reviewed()
  await amend(run, { action: 'stop', reason: 'стоп' })
  assert.equal(data(run).step, 'final')
  assert.equal(final(run).step, 'approved')
  await amend(run, { action: 'none', reason: 'дальше' })
  assert.equal(data(run).step, 'committing')
  assert.equal(passes(await ledger(run)), 1)
  run.controller.close()
})
const SECOND = 'review-4-02-lead.md:2'
// Both reviewers approve and the only expert has two CRITs.
async function twoRemarks (): Promise<Run> {
  const run = await start()
  await approve(run)
  const second = remark('CRIT', 'вторая').replace('1.', '2.')
  await member(run, 'expert', 'lead', `REVISE\n${remark('CRIT', 'дыра')}${second}`)
  return run
}
// Both reviewers of a full round after the first mark the two CRITs.
async function markBoth (run: Run): Promise<void> {
  assert.equal(final(run).step, 'review')
  assert.equal(final(run).round, 3)
  const marks = `${CRIT_ID} ACCEPTED_REJECTION – да\n${SECOND} ADDRESSED – да\n`
  for (const name of ['worker', 'lead']) {
    await member(run, 'reviewer', name, `${APPROVED}${marks}`)
  }
  assert.equal(status(run, CRIT_ID), 'rejected')
  assert.equal(final(run).step, 'recheck')
}
void test('a full round leaves a rejected CRIT of the academy to its expert',
  async () => {
    for (const mark of ['ADDRESSED', 'ACCEPTED_REJECTION']) {
      const run = await twoRemarks()
      await fix(run, [reject(CRIT_ID), { ...accept(SECOND), rewritten: true }], '02')
      await consultation(run)
      await architect(run, [reject(CRIT_ID)])
      await markBoth(run)
      assert.equal(members(run)[0].expert, true)
      await recheck(run, mark)
      assert.equal(status(run, CRIT_ID), 'settled')
      assert.equal(data(run).step, 'full-check')
      run.controller.close()
    }
  })
void test('a full round after a failed expert leaves the rejected CRIT to a reviewer',
  async () => {
    const run = await twoRemarks()
    await fix(run, [reject(CRIT_ID), accept(SECOND)], '02')
    await consultation(run)
    await architect(run, [reject(CRIT_ID)])
    assert.deepEqual(members(run).map((item) => item.expert), [true])
    await fail(run, EXPERT)
    await markBoth(run)
    assert.equal(members(run)[0].expert, undefined)
    await recheck(run, 'ADDRESSED')
    assert.equal(data(run).step, 'full-check')
    run.controller.close()
  })
void test('the full round of an amendment leaves a rejected CRIT to its expert',
  async () => {
    const run = await academy('CRIT')
    await architect(run, [reject(CRIT_ID)])
    await amend(run, await fixOrder(run))
    await consultation(run)
    await execute(run, '02')
    await acceptWork(run)
    await architect(run, [reject(CRIT_ID)])
    assert.equal(final(run).step, 'review')
    for (const name of ['worker', 'lead']) {
      await member(run, 'reviewer', name,
        `${APPROVED}${CRIT_ID} ACCEPTED_REJECTION – да\n`)
    }
    assert.equal(status(run, CRIT_ID), 'rejected')
    assert.equal(members(run)[0].expert, true)
    await recheck(run, 'ADDRESSED')
    assert.equal(data(run).step, 'full-check')
    run.controller.close()
  })
void test('a spec of an amendment leaves an unchecked lowered CRIT accepted',
  async () => {
    const run = await academy('CRIT')
    const questions = join(run.built.runDir, 'ask-4-01.md')
    await writeQuestions(questions)
    await architect(run, [{ ...accept(CRIT_ID), severity: 'WARN' }],
      { action: 'ask', questions_path: questions })
    await amend(run, await fixOrder(run))
    await execute(run, '02')
    await acceptWork(run)
    assert.equal(status(run, CRIT_ID), 'accepted')
    assert.equal(final(run).step, 'architect')
    for (const next of [{ action: 'none' }, await fixOrder(run)]) {
      await architect(run, [], next)
      assert.ok(lastText(run).includes(`нет решения по ${CRIT_ID}`), next.action)
    }
    assert.equal(data(run).executorRuns, 2)
    run.controller.close()
  })
void test('the reviewer of a failed expert gets the change the expert got', async () => {
  const run = await academy('CRIT')
  await fix(run, [{ ...accept(CRIT_ID), severity: 'WARN' }], '02')
  assert.equal(members(run)[0].expert, true)
  await fail(run, EXPERT)
  assert.equal(members(run)[0].expert, undefined)
  const text = lastText(run)
  assert.ok(text.includes(join(run.built.runDir, 'diff-02-from-01.patch')))
  assert.ok(text.includes(join(run.built.runDir, 'report-executor-02.md')))
  await recheck(run, 'ADDRESSED')
  assert.equal(data(run).step, 'full-check')
  run.controller.close()
})
void test('a replaced expert still gets the change after a full round', async () => {
  const run = await twoRemarks()
  await fix(run, [accept(CRIT_ID), { ...accept(SECOND), severity: 'WARN' }], '02')
  assert.deepEqual(members(run).map((item) => item.expert), [true])
  await fail(run, EXPERT)
  assert.equal(final(run).step, 'review')
  for (const name of ['worker', 'lead']) {
    await member(run, 'reviewer', name,
      `${APPROVED}${CRIT_ID} ADDRESSED – да\n${SECOND} ADDRESSED – да\n`)
  }
  assert.equal(final(run).step, 'recheck')
  assert.deepEqual(final(run).cycle.batch?.members.map((item) => item.ids), [[SECOND]])
  const text = lastText(run)
  assert.ok(text.includes(join(run.built.runDir, 'diff-02-from-01.patch')))
  assert.ok(text.includes(join(run.built.runDir, 'report-executor-02.md')))
  await recheck(run, 'ADDRESSED')
  assert.equal(data(run).step, 'full-check')
  run.controller.close()
})
void test('the expert still gets the change after a full round with no failure',
  async () => {
    const run = await twoRemarks()
    await fix(run, [
      { ...accept(CRIT_ID), rewritten: true }, { ...accept(SECOND), severity: 'WARN' }
    ], '02')
    assert.equal(final(run).step, 'review')
    for (const name of ['worker', 'lead']) {
      await member(run, 'reviewer', name,
        `${APPROVED}${CRIT_ID} ADDRESSED – да\n${SECOND} ADDRESSED – да\n`)
    }
    assert.equal(final(run).step, 'recheck')
    assert.deepEqual(members(run).map((item) => item.expert), [true])
    assert.deepEqual(final(run).cycle.batch?.members.map((item) => item.ids), [[SECOND]])
    const text = lastText(run)
    assert.ok(text.includes(join(run.built.runDir, 'diff-02-from-01.patch')))
    assert.ok(text.includes(join(run.built.runDir, 'report-executor-02.md')))
    await recheck(run, 'ADDRESSED')
    assert.equal(data(run).step, 'full-check')
    run.controller.close()
  })
// The text of the latest question to the human and how many there were.
async function asked (run: Run): Promise<{ count: number, text: string }> {
  const names = (await assignmentsOf(run, 'questions-')).sort()
  const last = names.at(-1) ?? ''
  const text = await readFile(join(run.built.runDir, last), 'utf8')
  return { count: names.length, text }
}
async function refuse (run: Run): Promise<void> {
  run.built.ui.script.push('2. Не продолжать: цикл ждёт')
  await run.controller.showPrompts()
  await settle(run.controller)
}
async function repeated (run: Run, step: string, action: object): Promise<void> {
  await refuse(run)
  const before = await asked(run)
  await amend(run, action)
  const after = await asked(run)
  assert.equal(after.count, before.count + 1)
  assert.ok(after.text.includes(`впереди ${step}`), step)
}
void test('the limit question names the step it stopped, a repeat too', async () => {
  const run = await start()
  await member(run, 'reviewer', 'worker', APPROVED)
  final(run).cycle.steps = final(run).cycle.limit
  await member(run, 'reviewer', 'lead', APPROVED)
  assert.ok((await asked(run)).text.includes('впереди проход академии'))
  const none = { action: 'none', reason: 'дальше' }
  await repeated(run, 'проход академии', none)
  await amend(run, await fixOrder(run))
  await refuse(run)
  await execute(run, '02')
  await acceptWork(run)
  assert.equal(final(run).step, 'limit')
  assert.ok((await asked(run)).text.includes('впереди полный раунд'))
  await repeated(run, 'полный раунд', none)
  const spec = run.built.spec
  await repeated(run, 'полный раунд',
    { action: 'spec', spec_path: spec?.path, sha256: spec?.sha256 })
  run.controller.close()
})
// An INFO waiting for a check holds no quorum but still takes a recheck.
void test('the limit question names a stopped recheck, a repeat too', async () => {
  const run = await start()
  await member(run, 'reviewer', 'worker', APPROVED)
  const review = final(run)
  review.db.remarks.push({
    id: 'review-4-01-worker.md:1',
    author: 'worker',
    round: 1,
    raised: 'INFO',
    severity: 'INFO',
    text: 'мелочь',
    property: 'данные не теряются',
    scope: 'любой повтор',
    status: 'done',
    history: []
  })
  review.cycle.steps = review.cycle.limit
  await member(run, 'reviewer', 'lead', APPROVED)
  assert.equal(final(run).step, 'limit')
  assert.ok((await ledger(run)).includes('нет, кворум редакции есть'))
  assert.ok((await asked(run)).text.includes('впереди перепроверка'))
  await repeated(run, 'перепроверка', { action: 'none', reason: 'дальше' })
  run.controller.close()
})
void test('the final review keeps whole the paths of a run directory with ", "',
  async () => {
    const run = await start(['lead'], 'owner/repo/20990101-01-a, b', async (dir, wt) => {
      // A new file already holding its attachment leaves the base of the run clean.
      await write(join(dir, 'spec-v01-files', 'new.txt'), 'new\n')
      await write(join(wt, 'new.txt'), 'new\n')
      await write(join(dir, 'spec-v01-edits', 'edit.txt'), 'edit\n')
      await write(join(dir, 'spec-v01-replace.diff'), '')
    })
    const dir = run.built.runDir
    const set = (stem: string): string[] => ['.md', '-files/', '-edits/', '-replace.diff']
      .map((part) => `\`${dir}/${stem}${part}\``)
    const spec = set('spec-v01')
    for (const name of ['worker', 'lead']) {
      const texts = run.built.subagents.calls.map((call) => call.text)
        .filter((text) => text.includes(`review-4-01-${name}.md`))
      assert.equal(texts.length, 1, name)
      for (const path of spec) assert.ok(texts[0].includes(path), `${name} has ${path}`)
    }
    await approve(run)
    await member(run, 'expert', 'lead', `REVISE\n${remark('CRIT', 'дыра')}`)
    await write(join(dir, 'fix-spec-01-files', 'fixed.txt'), 'fixed\n')
    await write(join(dir, 'fix-spec-01-edits', 'edit.txt'), 'edit\n')
    await write(join(dir, 'fix-spec-01-replace.diff'), '')
    await write(join(run.wtDir, 'fixed.txt'), 'fixed\n')
    await fix(run, [accept(CRIT_ID)], '02')
    await recheck(run, 'NOT ADDRESSED – не исправлено')
    await fix(run, [accept(CRIT_ID)], '03')
    assert.equal(final(run).round, 3)
    const fixSet = set('fix-spec-01')
    for (const item of final(run).reviewers) {
      const texts = run.built.subagents.calls.map((call) => call.text)
        .filter((text) => text.includes(item.review))
      assert.equal(texts.length, 1, item.name)
      for (const path of [...spec, ...fixSet]) {
        assert.ok(texts[0].includes(path), `${item.name} has ${path}`)
      }
    }
    run.controller.close()
  })
