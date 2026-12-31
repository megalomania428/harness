// cspell:ignore Сводка Скаут Спека несуществующее
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import type { ModelChoice } from '../src/core/models.ts'
import { RpcError } from '../src/core/rpc.ts'
import type { RunController } from '../src/core/run.ts'
import type { StageRegistry } from '../src/core/stage.ts'
import { inspectionStage, type InspectionResult } from '../src/stages/inspection/index.ts'
import { setupStage } from '../src/stages/setup/index.ts'
import { buildRun, json, validSetup, type BuiltRun } from './run-builder.ts'
// Lets the queue of the controller run to rest.
async function settle (controller: RunController): Promise<void> {
  for (let round = 0; round < 30; round++) {
    await controller.idle()
    await new Promise((resolve) => setImmediate(resolve))
  }
}
const STAGES: StageRegistry = { setup: setupStage, inspection: inspectionStage }
const WORKER: ModelChoice = { id: 'fake/worker', thinking: 'medium' }
const LEAD: ModelChoice = { id: 'fake/lead', thinking: 'high' }
const DONE = { status: 'DONE', summary: 'найдено' }
interface Run {
  built: BuiltRun
  controller: RunController
}
async function started (): Promise<Run> {
  const setup = validSetup()
  const built = await buildRun({
    stage: { id: 'inspection', data: {} },
    setup: { ...setup, models: { ...setup.models, scout: [WORKER, LEAD] } },
    worktree: true
  })
  const controller = built.controller(STAGES)
  controller.start()
  await controller.begin({}, 'inspection')
  await settle(controller)
  return { built, controller }
}
function launches (run: Run): Array<{ method: string, text: string, runId: string }> {
  return run.built.subagents.calls
    .filter((call) => call.method === 'spawn' || call.method === 'resume')
    .map((call) => ({ method: call.method, text: call.text, runId: call.runId ?? '' }))
}
function turns (run: Run): string[] {
  return launches(run).map((call) => call.text)
    .filter((text) => text.includes('# Архитектор:'))
}
function lastTurn (run: Run): string {
  return turns(run).at(-1) ?? ''
}
function scoutCalls (run: Run): string[] {
  return launches(run).map((call) => call.text)
    .filter((text) => text.includes('# Скаут:'))
}
// The latest assignment of the scout whose report it names.
function scoutRun (run: Run, report: string): string {
  return launches(run)
    .filter((call) => call.text.includes('# Скаут:') && call.text.includes(report))
    .at(-1)?.runId ?? ''
}
function outcome (run: Run): InspectionResult | undefined {
  return run.controller.snapshot.results.inspection as InspectionResult | undefined
}
function file (run: Run, name: string): string {
  return join(run.built.runDir, name)
}
async function architect (run: Run, value: unknown): Promise<void> {
  const call = launches(run).filter((item) => item.text.includes('# Архитектор:')).at(-1)
  run.built.subagents.complete(call?.runId ?? '', json(value))
  await settle(run.controller)
}
async function scout (run: Run, report: string, value: unknown): Promise<void> {
  run.built.subagents.complete(scoutRun(run, report), json(value))
  await settle(run.controller)
}
// Answers without JSON until the core gives the request up as a technical failure.
async function broken (run: Run, report: string): Promise<void> {
  let runId = scoutRun(run, report)
  for (let count = 0; count < 4; count++) {
    run.built.subagents.complete(runId, 'no json here')
    await settle(run.controller)
    runId = run.built.subagents.lastRun()
  }
}
async function inquiry (run: Run, turn: number): Promise<string> {
  const path = file(run, `inquiry-${String(turn).padStart(2, '0')}.md`)
  await writeFile(path, '# Вопросы к инспекции\n\n- Где настраивается X?\n')
  return path
}
interface SpecAction {
  action: string
  spec_path: string
  sha256: string
}
async function spec (run: Run): Promise<SpecAction> {
  const path = file(run, 'spec-v01.md')
  await writeFile(path, '# Спека\n')
  const sha256 = createHash('sha256').update('# Спека\n').digest('hex')
  return { action: 'spec', spec_path: path, sha256 }
}
void test('every scout gets the inquiry and the summary names each report', async () => {
  const run = await started()
  await architect(run, {
    action: 'inspect', mode: 'all', inquiry_path: await inquiry(run, 1)
  })
  const worker = file(run, 'facts-01-worker.md')
  const lead = file(run, 'facts-01-lead.md')
  assert.equal(scoutCalls(run).length, 2)
  for (const report of [worker, lead]) {
    await writeFile(report, '# Факты\n')
    await scout(run, report, DONE)
  }
  assert.equal(turns(run).length, 2)
  assert.ok(lastTurn(run).includes(worker) && lastTurn(run).includes(lead))
  const summary = file(run, 'facts-01.md')
  const value = await spec(run)
  await architect(run, value)
  assert.ok(lastTurn(run).includes(`нет сводки фактов ${summary}`))
  await writeFile(summary, '# Сводка\n\n- частью: worker (facts-01-worker.md)\n')
  await architect(run, value)
  const last = lastTurn(run)
  assert.ok(last.includes('не ссылается на отчёты facts-01-lead.md'))
  assert.ok(last.includes(summary) && !last.includes(file(run, 'facts-03.md')))
  assert.equal(outcome(run), undefined)
  await writeFile(summary, '# Сводка\n\n- facts-01-worker.md, facts-01-lead.md\n')
  await architect(run, value)
  assert.equal(outcome(run)?.spec.sha256, value.sha256)
})
void test('a report missing after DONE goes back three times, then fails', async () => {
  const run = await started()
  await architect(run, {
    action: 'inspect', mode: 'all', inquiry_path: await inquiry(run, 1)
  })
  const worker = file(run, 'facts-01-worker.md')
  const lead = file(run, 'facts-01-lead.md')
  await writeFile(lead, '# Факты\n')
  await scout(run, lead, DONE)
  for (let count = 1; count <= 4; count++) await scout(run, worker, DONE)
  const back = launches(run).filter((call) =>
    call.text.startsWith('Ответ не прошёл проверку регламента: нет отчёта'))
  assert.equal(back.length, 3)
  assert.equal(turns(run).length, 2)
  const last = lastTurn(run)
  assert.ok(last.includes(lead) && last.includes(`нет отчёта ${worker}`))
  assert.ok(last.includes('Набор скаутов неполный'))
})
void test('the report of a BLOCKED scout still goes to the summary', async () => {
  const run = await started()
  await architect(run, {
    action: 'inspect', mode: 'all', inquiry_path: await inquiry(run, 1)
  })
  const worker = file(run, 'facts-01-worker.md')
  const lead = file(run, 'facts-01-lead.md')
  await writeFile(worker, '# Факты\n')
  await scout(run, worker, { status: 'BLOCKED', summary: 'нет доступа' })
  await writeFile(lead, '# Факты\n')
  await scout(run, lead, DONE)
  const last = lastTurn(run)
  assert.ok(last.includes(worker) && !last.includes('Набор скаутов неполный'))
  const summary = file(run, 'facts-01.md')
  await writeFile(summary, '- facts-01-lead.md\n')
  await architect(run, await spec(run))
  assert.ok(lastTurn(run).includes('не ссылается на отчёты facts-01-worker.md'))
})
void test('scouts that all go without reports wait for the human', async () => {
  const run = await started()
  await architect(run, {
    action: 'inspect', mode: 'all', inquiry_path: await inquiry(run, 1)
  })
  for (const report of [file(run, 'facts-01-worker.md'), file(run, 'facts-01-lead.md')]) {
    for (let count = 1; count <= 4; count++) await scout(run, report, DONE)
  }
  assert.equal(run.controller.snapshot.prompts.length, 1)
  assert.equal(turns(run).length, 1)
  assert.equal(scoutCalls(run).length, 8)
  run.built.ui.script.push('Повторить')
  await run.controller.showPrompts()
  await settle(run.controller)
  assert.equal(run.controller.snapshot.prompts.length, 0)
  assert.equal(scoutCalls(run).length, 10)
})
void test('reports of failed scouts go on once the human lets the round go', async () => {
  for (const late of [false, true]) {
    const run = await started()
    await architect(run, {
      action: 'inspect', mode: 'all', inquiry_path: await inquiry(run, 1)
    })
    const worker = file(run, 'facts-01-worker.md')
    const lead = file(run, 'facts-01-lead.md')
    await writeFile(worker, '# Факты\n')
    await broken(run, worker)
    for (let count = 1; count <= 4; count++) await scout(run, lead, DONE)
    assert.equal(run.controller.snapshot.prompts.length, 1)
    assert.equal(run.controller.snapshot.paused, undefined)
    assert.equal(turns(run).length, 1)
    // A report that lands while the form waits counts as well.
    if (late) await writeFile(lead, '# Факты\n')
    run.built.ui.script.push('Вернуть архитектору без отчётов')
    await run.controller.showPrompts()
    await settle(run.controller)
    assert.equal(run.controller.snapshot.prompts.length, 0)
    assert.equal(turns(run).length, 2)
    const summary = file(run, 'facts-01.md')
    const last = lastTurn(run)
    assert.ok(last.includes(worker) && last.includes(summary))
    const named = last.split('Продолжить с отчётами на диске: ')[1]?.split(';')[0] ?? ''
    assert.deepEqual(named.split(', ').sort(), (late ? [worker, lead] : [worker]).sort())
    assert.equal(last.includes('Набор скаутов неполный'), !late)
    await writeFile(summary, '- нет\n')
    await architect(run, await spec(run))
    const refused = lastTurn(run).split('не ссылается на отчёты ')[1]
      ?.split(/;|\. Исправить/)[0] ?? ''
    const missing = late
      ? ['facts-01-lead.md', 'facts-01-worker.md']
      : ['facts-01-worker.md']
    assert.deepEqual(refused.split(', ').sort(), missing)
    assert.equal(outcome(run), undefined)
  }
})
void test('a technical failure of every scout pauses even with a report', async () => {
  for (const order of ['returns first', 'all technical']) {
    const run = await started()
    await architect(run, {
      action: 'inspect', mode: 'all', inquiry_path: await inquiry(run, 1)
    })
    const worker = file(run, 'facts-01-worker.md')
    const lead = file(run, 'facts-01-lead.md')
    await writeFile(worker, '# Факты\n')
    if (order === 'returns first') {
      for (let count = 1; count <= 4; count++) await scout(run, lead, DONE)
      await broken(run, worker)
    } else {
      await broken(run, worker)
      await broken(run, lead)
    }
    assert.ok(run.controller.snapshot.paused !== undefined, order)
    assert.equal(run.controller.snapshot.prompts.length, 0, order)
    assert.equal(turns(run).length, 1, order)
    // The core sends the last failed scout its request again; it answers this time.
    await run.controller.resume()
    await settle(run.controller)
    await writeFile(order === 'returns first' ? worker : lead, '# Факты\n')
    run.built.subagents.complete(run.built.subagents.lastRun(), json(DONE))
    await settle(run.controller)
    assert.equal(run.controller.snapshot.paused, undefined, order)
    assert.equal(turns(run).length, 2, order)
    assert.ok(lastTurn(run).includes(worker), order)
    const summary = file(run, 'facts-01.md')
    await writeFile(summary, '- нет\n')
    await architect(run, await spec(run))
    const refused = lastTurn(run).split('не ссылается на отчёты ')[1]
      ?.split(/;|\. Исправить/)[0] ?? ''
    const missing = order === 'returns first'
      ? ['facts-01-worker.md']
      : ['facts-01-lead.md', 'facts-01-worker.md']
    assert.deepEqual(refused.split(', ').sort(), missing, order)
    assert.equal(outcome(run), undefined, order)
  }
})
void test('a summary passed once is checked again after another refusal', async () => {
  for (const kind of ['inquiry', 'spec', 'questions']) {
    const run = await started()
    await architect(run, {
      action: 'inspect', mode: 'all', inquiry_path: await inquiry(run, 1)
    })
    const worker = file(run, 'facts-01-worker.md')
    const lead = file(run, 'facts-01-lead.md')
    for (const report of [worker, lead]) {
      await writeFile(report, '# Факты\n')
      await scout(run, report, DONE)
    }
    const summary = file(run, 'facts-01.md')
    await writeFile(summary, '- facts-01-worker.md, facts-01-lead.md\n')
    const wrong = kind === 'inquiry'
      ? { action: 'inspect', mode: 'main', inquiry_path: file(run, 'inquiry-09.md') }
      : kind === 'spec'
        ? { ...await spec(run), sha256: '0'.repeat(64) }
        : { action: 'ask', questions_path: file(run, 'ask-09.md') }
    await architect(run, wrong)
    const refused = lastTurn(run)
    assert.ok(refused.includes('Ответ не прошёл проверку регламента'), kind)
    assert.ok(refused.includes(summary), kind)
    assert.ok(!refused.includes(file(run, 'facts-02.md')), kind)
    await writeFile(summary, '- facts-01-worker.md\n')
    await architect(run, await spec(run))
    assert.ok(lastTurn(run).includes('не ссылается на отчёты facts-01-lead.md'), kind)
    assert.equal(outcome(run), undefined, kind)
  }
})
void test('main goes to the first scout; a new topic compacts its session', async () => {
  const run = await started()
  await architect(run, {
    action: 'inspect', mode: 'main', inquiry_path: await inquiry(run, 1)
  })
  const report = file(run, 'facts-01-worker.md')
  assert.equal(scoutCalls(run).length, 1)
  await writeFile(report, '# Факты\n')
  await scout(run, report, DONE)
  await writeFile(file(run, 'facts-01.md'), '- facts-01-worker.md\n')
  await architect(run, {
    action: 'inspect',
    mode: 'main',
    new_topic: true,
    inquiry_path: await inquiry(run, 2)
  })
  const call = launches(run).at(-1)
  assert.equal(call?.method, 'resume')
  assert.ok(call?.text.includes('compact_context'))
  assert.ok(!launches(run).some((item) => item.text.includes('-lead.md')))
})
void test('a refused inquiry goes back to the architect before any scout', async () => {
  const run = await started()
  await architect(run, {
    action: 'inspect', mode: 'all', inquiry_path: file(run, 'inquiry-01.md')
  })
  assert.equal(scoutCalls(run).length, 0)
  assert.ok(lastTurn(run).includes('нет файла вопросов инспекции'))
})
void test('precedents without candidates start no scout', async () => {
  const run = await started()
  await architect(run, {
    action: 'precedents',
    keywords: ['несуществующее'],
    inquiry_path: await inquiry(run, 1)
  })
  assert.equal(scoutCalls(run).length, 0)
  assert.equal(turns(run).length, 2)
  assert.ok(lastTurn(run).includes('кандидатов по словам несуществующее нет'))
})
void test('precedents hand the candidates of the regulation to every scout', async () => {
  const run = await started()
  const old = join(run.controller.snapshot.specsRepo, 'owner/repo/20981231-01-old')
  await mkdir(old, { recursive: true })
  await writeFile(join(old, 'decisions.md'), '1. Ключевое решение\n')
  await architect(run, {
    action: 'precedents', keywords: ['ключевое'], inquiry_path: await inquiry(run, 1)
  })
  const candidates = file(run, 'precedents-01.md')
  assert.ok((await readFile(candidates, 'utf8')).includes('20981231-01'))
  const calls = scoutCalls(run)
  assert.equal(calls.length, 2)
  assert.ok(calls.every((text) => text.includes(candidates)))
})
void test('a repeat of precedents that starts no scout keeps the reports', async () => {
  for (const cause of ['no candidates', 'search fails', 'full set']) {
    const run = await started()
    const project = join(run.controller.snapshot.specsRepo, 'owner/repo')
    const old = join(project, '20981231-01-old')
    await mkdir(old, { recursive: true })
    await writeFile(join(old, 'decisions.md'), '1. Ключевое решение\n')
    await architect(run, {
      action: 'precedents', keywords: ['ключевое'], inquiry_path: await inquiry(run, 1)
    })
    const worker = file(run, 'facts-01-worker.md')
    const lead = file(run, 'facts-01-lead.md')
    await writeFile(worker, '# Факты\n')
    await broken(run, worker)
    for (let count = 1; count <= 4; count++) await scout(run, lead, DONE)
    assert.equal(run.controller.snapshot.prompts.length, 1, cause)
    await rm(old, { recursive: true })
    // A report that lands while the form waits makes the set full.
    if (cause === 'full set') await writeFile(lead, '# Факты\n')
    // An unreadable run directory makes the search itself fail.
    const locked = join(project, '20981231-02-locked')
    if (cause === 'search fails') {
      await mkdir(locked)
      await chmod(locked, 0o000)
    }
    const calls = scoutCalls(run).length
    run.built.ui.script.push('Повторить')
    await run.controller.showPrompts()
    await settle(run.controller)
    if (cause === 'search fails') await chmod(locked, 0o755)
    assert.equal(scoutCalls(run).length, calls, cause)
    assert.equal(turns(run).length, 2, cause)
    const last = lastTurn(run)
    const text = cause === 'search fails'
      ? 'не удался'
      : 'кандидатов по словам ключевое нет'
    assert.ok(last.includes(text), cause)
    const named = last.split('Отчёты прежней попытки на диске: ')[1]?.split(';')[0] ?? ''
    const full = cause === 'full set'
    const expected = full ? [worker, lead] : [worker]
    assert.deepEqual(named.split(', ').sort(), expected.sort(), cause)
    assert.equal(last.includes('Набор скаутов неполный'), !full, cause)
    await writeFile(file(run, 'facts-01.md'), '- нет\n')
    await architect(run, await spec(run))
    const refused = lastTurn(run).split('не ссылается на отчёты ')[1]
      ?.split(/;|\. Исправить/)[0] ?? ''
    const missing = full
      ? ['facts-01-lead.md', 'facts-01-worker.md']
      : ['facts-01-worker.md']
    assert.deepEqual(refused.split(', ').sort(), missing, cause)
    assert.equal(outcome(run), undefined, cause)
  }
})
void test('a repeat of a stalled round does not compact the scouts again', async () => {
  const run = await started()
  await architect(run, {
    action: 'inspect', mode: 'all', inquiry_path: await inquiry(run, 1)
  })
  for (const report of [file(run, 'facts-01-worker.md'), file(run, 'facts-01-lead.md')]) {
    await writeFile(report, '# Факты\n')
    await scout(run, report, DONE)
  }
  await writeFile(file(run, 'facts-01.md'), '- facts-01-worker.md facts-01-lead.md\n')
  await architect(run, {
    action: 'inspect', mode: 'all', new_topic: true, inquiry_path: await inquiry(run, 2)
  })
  const compacted = launches(run).slice(-2)
  assert.ok(compacted.every((call) => call.text.includes('compact_context')))
  await writeFile(file(run, 'facts-02-worker.md'), '# Факты\n')
  // The compaction message names the assignment file, so the scouts answer by run.
  for (const [index, call] of compacted.entries()) {
    let runId = call.runId
    for (let count = 0; count < 4; count++) {
      run.built.subagents.complete(runId, index === 0 ? 'no json here' : json(DONE))
      await settle(run.controller)
      runId = run.built.subagents.lastRun()
    }
  }
  assert.equal(run.controller.snapshot.prompts.length, 1)
  const before = launches(run).length
  run.built.ui.script.push('Повторить')
  await run.controller.showPrompts()
  await settle(run.controller)
  const retried = launches(run).slice(before)
  assert.equal(retried.length, 2)
  assert.ok(retried.every((call) => call.text.includes('# Скаут:')))
  assert.ok(retried.every((call) => !call.text.includes('compact_context')))
})
void test('an error of pi-subagents pauses the run and keeps the scout', async () => {
  const run = await started()
  run.built.subagents.failNext = new RpcError('error', 'boom')
  await architect(run, {
    action: 'inspect', mode: 'all', inquiry_path: await inquiry(run, 1)
  })
  assert.ok((run.controller.snapshot.paused?.reason ?? '').includes('boom'))
  await run.controller.resume()
  await settle(run.controller)
  assert.equal(run.controller.snapshot.paused, undefined)
  assert.equal(scoutCalls(run).length, 2)
  for (const name of ['worker', 'lead']) {
    const report = file(run, `facts-01-${name}.md`)
    await writeFile(report, '# Факты\n')
    await scout(run, report, DONE)
  }
  assert.equal(turns(run).length, 2)
  assert.ok(!lastTurn(run).includes('boom'))
})
void test('a round where every scout fails pauses the run', async () => {
  const run = await started()
  await architect(run, {
    action: 'inspect', mode: 'all', inquiry_path: await inquiry(run, 1)
  })
  const reports = [file(run, 'facts-01-lead.md'), file(run, 'facts-01-worker.md')]
  for (const report of reports) {
    let runId = scoutRun(run, report)
    for (let count = 0; count < 4; count++) {
      run.built.subagents.complete(runId, 'no json here')
      await settle(run.controller)
      runId = run.built.subagents.lastRun()
    }
  }
  assert.ok(run.controller.snapshot.paused !== undefined)
  assert.equal(turns(run).length, 1)
})
