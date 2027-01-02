// cspell:ignore спеки спека
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { after, beforeEach, test } from 'node:test'
import { SKIP_LABEL } from '../src/core/form.ts'
import type { RunController } from '../src/core/run.ts'
import type { StageRegistry } from '../src/core/stage.ts'
import { loadState, saveState } from '../src/core/state.ts'
import { inspectionStage, type InspectionResult } from '../src/stages/inspection/index.ts'
import { RESEARCH, type ResearchHandler } from '../src/stages/inspection/research.ts'
import { setupStage } from '../src/stages/setup/index.ts'
import { buildRun, json, validSetup, WORKER, type BuiltRun } from './run-builder.ts'
// Lets the queue of the controller and the forms outside it run to rest.
async function settle (controller: RunController): Promise<void> {
  for (let round = 0; round < 30; round++) {
    await controller.idle()
    await new Promise((resolve) => setImmediate(resolve))
  }
}
const STAGES: StageRegistry = { setup: setupStage, inspection: inspectionStage }
// Each test stands in its own handlers: real ones of a later task are put aside and come
// back after the file.
const REAL = { ...RESEARCH }
beforeEach(() => {
  delete RESEARCH.inspect
  delete RESEARCH.precedents
  delete RESEARCH.consult
})
after(() => {
  Object.assign(RESEARCH, REAL)
})
interface Run {
  built: BuiltRun
  controller: RunController
}
async function started (): Promise<Run> {
  const built = await buildRun({
    stage: { id: 'inspection', data: {} }, setup: validSetup(), worktree: true
  })
  const controller = built.controller(STAGES)
  controller.start()
  await controller.begin({}, 'inspection')
  await settle(controller)
  return { built, controller }
}
async function answer (run: Run, value: unknown): Promise<void> {
  run.built.subagents.complete(run.built.subagents.lastRun(), json(value))
  await settle(run.controller)
}
// The check at the answer never lets such a path through, so only a saved run holds it.
async function reopenWith (run: Run, path: string): Promise<void> {
  const saved = await loadState(run.built.runDir)
  const data = saved.stage?.data as { blocked: { question_path: string } }
  data.blocked.question_path = path
  await saveState(saved)
  run.controller.close()
  run.built.state = saved
  run.controller = run.built.controller(STAGES, {}, saved)
  run.controller.start()
  await run.controller.reconcile()
  await settle(run.controller)
}
// The assignments of the architect, without the ones of the agents of a research.
function turns (run: Run): string[] {
  return run.built.subagents.calls
    .filter((call) => call.method === 'spawn' || call.method === 'resume')
    .map((call) => call.text)
    .filter((text) => text.includes('# Архитектор:'))
}
// A function, so an assertion of no result does not narrow a later read.
function outcome (run: Run): InspectionResult | undefined {
  return run.controller.snapshot.results.inspection as InspectionResult | undefined
}
function lastTurn (run: Run): string {
  return turns(run).at(-1) ?? ''
}
async function writeAsk (path: string): Promise<void> {
  const options = [{ value: 'a', label: 'A' }]
  const questions = [{ id: 'q1', question: 'Как быть?', options }]
  const body = JSON.stringify({ questions })
  await writeFile(path, `# Вопросы\n\n\`\`\`json\n${body}\n\`\`\`\n`)
}
// The stage takes only a filled inquiry file of the turn that asks for the research.
async function writeInquiry (run: Run, turn: number): Promise<string> {
  const path = join(run.built.runDir, `inquiry-${String(turn).padStart(2, '0')}.md`)
  await writeFile(path, '# Вопросы к инспекции\n')
  return path
}
async function writeSpec (run: Run): Promise<{ path: string, sha256: string }> {
  const path = join(run.built.runDir, 'spec-v01.md')
  await writeFile(path, '# Спека\n')
  return { path, sha256: createHash('sha256').update('# Спека\n').digest('hex') }
}
// A research handler that is done at once, as task 050 may add it.
function instant (log: string[]): ResearchHandler {
  return {
    start: async () => {
      log.push('start')
      return { kind: 'done', event: 'Отчёты инспекции готовы.' }
    },
    onAnswer: async () => ({ kind: 'done', event: 'Отчёты инспекции готовы.' })
  }
}
void test('the architect asks the human and leaves with the checked spec', async () => {
  const run = await started()
  const ask = join(run.built.runDir, 'ask-01.md')
  assert.ok(lastTurn(run).includes('Пользователь сейчас: на месте'))
  await writeAsk(ask)
  await answer(run, { action: 'ask', questions_path: ask })
  assert.equal(run.controller.snapshot.prompts.length, 1)
  run.built.ui.script.push('1. A')
  await run.controller.showPrompts()
  await settle(run.controller)
  const decisions = await readFile(join(run.built.runDir, 'decisions.md'), 'utf8')
  assert.ok(decisions.includes('Как быть?') && decisions.includes('selected a'))
  assert.equal(turns(run).length, 2)
  assert.ok(lastTurn(run).includes('ask-01.md – они записаны в decisions.md'))
  const again = join(run.built.runDir, 'ask-02.md')
  await writeAsk(again)
  await answer(run, { action: 'ask', questions_path: again })
  run.built.ui.script.push(SKIP_LABEL)
  await run.controller.showPrompts()
  await settle(run.controller)
  assert.ok(lastTurn(run).includes('ни на один вопрос раунда ответа нет'))
  const spec = await writeSpec(run)
  await answer(run, { action: 'spec', spec_path: spec.path, sha256: spec.sha256 })
  const result = outcome(run)
  assert.deepEqual(result, { spec, presence: { threshold: 3, rounds: 0 } })
  const ledger = await readFile(join(run.built.runDir, 'ledger.md'), 'utf8')
  assert.ok(ledger.includes(`версия спеки: ${spec.path} ${spec.sha256}`))
})
void test('the fourth refused answer goes to the human, who sends it back', async () => {
  const run = await started()
  const spec = await writeSpec(run)
  for (let count = 0; count < 4; count++) {
    await answer(run, { action: 'spec', spec_path: spec.path, sha256: '0'.repeat(64) })
  }
  assert.equal(turns(run).length, 4)
  assert.equal(run.controller.snapshot.prompts.length, 1)
  assert.equal(outcome(run), undefined)
  run.built.ui.script.push('Вернуть архитектору ещё раз', 'смотри SHA256')
  await run.controller.showPrompts()
  await settle(run.controller)
  assert.equal(run.controller.snapshot.prompts.length, 0)
  assert.equal(turns(run).length, 5)
  assert.ok(lastTurn(run).includes('Комментарий пользователя: смотри SHA256'))
})
void test('an action without its handler waits for the human until a retry', async () => {
  const run = await started()
  const inquiry = await writeInquiry(run, 1)
  await answer(run, { action: 'inspect', mode: 'all', inquiry_path: inquiry })
  assert.equal(run.controller.snapshot.prompts.length, 1)
  assert.equal(turns(run).length, 1)
  const log: string[] = []
  RESEARCH.inspect = instant(log)
  try {
    run.built.ui.script.push('Повторить')
    await run.controller.showPrompts()
    await settle(run.controller)
    assert.deepEqual(log, ['start'])
    assert.equal(run.controller.snapshot.prompts.length, 0)
    assert.ok(lastTurn(run).includes('Отчёты инспекции готовы.'))
    assert.ok(lastTurn(run).includes(join(run.built.runDir, 'facts-01.md')))
  } finally {
    delete RESEARCH.inspect
  }
})
void test('three research rounds without questions mark the human away', async () => {
  const run = await started()
  RESEARCH.inspect = instant([])
  try {
    for (let count = 1; count <= 3; count++) {
      const inquiry = await writeInquiry(run, count)
      await answer(run, { action: 'inspect', mode: 'main', inquiry_path: inquiry })
      const away = lastTurn(run).includes('Пользователь сейчас: ушёл')
      assert.equal(away, count === 3, `round ${String(count)}`)
    }
    const spec = await writeSpec(run)
    await answer(run, { action: 'spec', spec_path: spec.path, sha256: spec.sha256 })
    const result = outcome(run)
    assert.deepEqual(result?.presence, { threshold: 3, rounds: 3 })
  } finally {
    delete RESEARCH.inspect
  }
})
void test('answers given during the research go with its turn', async () => {
  const run = await started()
  const ask = join(run.built.runDir, 'ask-01.md')
  const inquiry = await writeInquiry(run, 1)
  RESEARCH.inspect = {
    start: async (ctx, action, paths) => {
      await ctx.request({
        role: 'scout',
        model: WORKER,
        template: { stage: 'inspection', name: 'scout-facts' },
        data: { inquiry_path: action.inquiry_path ?? '', facts_path: paths.facts },
        purpose: 'test:scout'
      })
      return { kind: 'working', data: {} }
    },
    onAnswer: async () => ({ kind: 'done', event: 'Отчёты инспекции готовы.' })
  }
  try {
    await writeAsk(ask)
    await answer(run, {
      action: 'inspect', mode: 'all', inquiry_path: inquiry, questions_path: ask
    })
    const scout = run.built.subagents.lastRun()
    run.built.ui.script.push('1. A')
    await run.controller.showPrompts()
    await settle(run.controller)
    assert.equal(turns(run).length, 1)
    run.built.subagents.complete(scout, json({ status: 'DONE', summary: 'готово' }))
    await settle(run.controller)
    const last = lastTurn(run)
    assert.ok(last.includes('Отчёты инспекции готовы.') && last.includes('ask-01.md'))
  } finally {
    delete RESEARCH.inspect
  }
})
// Questions asked with an instant research, answered while the next turn is out.
async function answeredDuringTurn (run: Run): Promise<void> {
  const ask = join(run.built.runDir, 'ask-01.md')
  const inquiry = await writeInquiry(run, 1)
  await writeAsk(ask)
  await answer(run, {
    action: 'inspect', mode: 'main', inquiry_path: inquiry, questions_path: ask
  })
  assert.equal(turns(run).length, 2)
  run.built.ui.script.push('1. A')
  await run.controller.showPrompts()
  await settle(run.controller)
  assert.equal(turns(run).length, 2)
}
void test('a spec written while answers came is sent back with them', async () => {
  const run = await started()
  RESEARCH.inspect = instant([])
  try {
    await answeredDuringTurn(run)
    const spec = await writeSpec(run)
    await answer(run, { action: 'spec', spec_path: spec.path, sha256: spec.sha256 })
    assert.equal(outcome(run), undefined)
    assert.equal(turns(run).length, 3)
    const last = lastTurn(run)
    assert.ok(last.includes('ask-01.md') && last.includes('Спека не принята'))
    await answer(run, { action: 'spec', spec_path: spec.path, sha256: spec.sha256 })
    const result = outcome(run)
    assert.deepEqual(result?.spec, spec)
  } finally {
    delete RESEARCH.inspect
  }
})
void test('new questions keep no answers back; the spec waits for them', async () => {
  const run = await started()
  RESEARCH.inspect = instant([])
  try {
    await answeredDuringTurn(run)
    const ask = join(run.built.runDir, 'ask-02.md')
    await writeAsk(ask)
    await answer(run, { action: 'ask', questions_path: ask })
    assert.equal(run.controller.snapshot.prompts.length, 1)
    assert.equal(turns(run).length, 3)
    assert.ok(lastTurn(run).includes('ask-01.md – они записаны в decisions.md'))
    const spec = await writeSpec(run)
    await answer(run, { action: 'spec', spec_path: spec.path, sha256: spec.sha256 })
    assert.equal(outcome(run), undefined)
    assert.equal(run.controller.snapshot.prompts.length, 1)
    assert.equal(turns(run).length, 3)
    run.built.ui.script.push('1. A')
    await run.controller.showPrompts()
    await settle(run.controller)
    assert.equal(turns(run).length, 4)
    assert.ok(lastTurn(run).includes('нет ответов на вопросы ask-02'))
    await answer(run, { action: 'spec', spec_path: spec.path, sha256: spec.sha256 })
    assert.deepEqual(outcome(run)?.spec, spec)
  } finally {
    delete RESEARCH.inspect
  }
})
void test('a spec of an amendment waits for open questions', async () => {
  const run = await started()
  const ask = join(run.built.runDir, 'ask-01.md')
  await writeAsk(ask)
  await answer(run, { action: 'ask', questions_path: ask })
  const spec = await writeSpec(run)
  await run.controller.amend('task', 'новая редакция')
  await settle(run.controller)
  assert.ok(lastTurn(run).includes('Архитектор: поправка прогона'))
  await answer(run, { action: 'spec', spec_path: spec.path, sha256: spec.sha256 })
  assert.equal(outcome(run), undefined)
  assert.equal(turns(run).length, 2)
  run.built.ui.script.push('1. A')
  await run.controller.showPrompts()
  await settle(run.controller)
  assert.equal(turns(run).length, 3)
  const last = lastTurn(run)
  assert.ok(last.includes('ask-01.md – они записаны в decisions.md'))
  assert.ok(last.includes('Спека по поправке не принята: нет ответов на вопросы ask-01'))
  await answer(run, { action: 'spec', spec_path: spec.path, sha256: spec.sha256 })
  assert.deepEqual(outcome(run)?.spec, spec)
})
void test('an amendment during the research brings the human back', async () => {
  const run = await started()
  let starts = 0
  RESEARCH.inspect = {
    start: async (ctx, action, paths) => {
      starts++
      if (starts < 4) return { kind: 'done', event: 'Отчёты инспекции готовы.' }
      await ctx.request({
        role: 'scout',
        model: WORKER,
        template: { stage: 'inspection', name: 'scout-facts' },
        data: { inquiry_path: action.inquiry_path ?? '', facts_path: paths.facts },
        purpose: 'test:scout'
      })
      return { kind: 'working', data: {} }
    },
    onAnswer: async () => ({ kind: 'done', event: 'Отчёты инспекции готовы.' })
  }
  try {
    for (let count = 1; count <= 4; count++) {
      const inquiry = await writeInquiry(run, count)
      await answer(run, { action: 'inspect', mode: 'main', inquiry_path: inquiry })
    }
    assert.ok(lastTurn(run).includes('Пользователь сейчас: ушёл'))
    const scout = run.built.subagents.lastRun()
    await run.controller.amend('task', 'новая редакция')
    await settle(run.controller)
    await answer(run, { action: 'none', reason: 'учтено в исследовании' })
    run.built.subagents.complete(scout, json({ status: 'DONE', summary: 'готово' }))
    await settle(run.controller)
    const last = lastTurn(run)
    assert.ok(last.includes('Отчёты инспекции готовы.'))
    assert.ok(last.includes('Пользователь сейчас: на месте'))
  } finally {
    delete RESEARCH.inspect
  }
})
void test('an amendment spec waits for answers given in the research', async () => {
  const run = await started()
  const ask = join(run.built.runDir, 'ask-01.md')
  const inquiry = await writeInquiry(run, 1)
  RESEARCH.inspect = {
    start: async (ctx, action, paths) => {
      await ctx.request({
        role: 'scout',
        model: WORKER,
        template: { stage: 'inspection', name: 'scout-facts' },
        data: { inquiry_path: action.inquiry_path ?? '', facts_path: paths.facts },
        purpose: 'test:scout'
      })
      return { kind: 'working', data: {} }
    },
    onAnswer: async () => ({ kind: 'done', event: 'Отчёты инспекции готовы.' })
  }
  try {
    await writeAsk(ask)
    await answer(run, {
      action: 'inspect', mode: 'all', inquiry_path: inquiry, questions_path: ask
    })
    const scout = run.built.subagents.lastRun()
    run.built.ui.script.push('1. A')
    await run.controller.showPrompts()
    await settle(run.controller)
    const spec = await writeSpec(run)
    await run.controller.amend('task', 'новая редакция')
    await settle(run.controller)
    await answer(run, { action: 'spec', spec_path: spec.path, sha256: spec.sha256 })
    assert.equal(outcome(run), undefined)
    run.built.subagents.complete(scout, json({ status: 'DONE', summary: 'готово' }))
    await settle(run.controller)
    const last = lastTurn(run)
    assert.ok(last.includes('ask-01.md – они записаны в decisions.md'))
    assert.ok(last.includes('Спека по поправке не принята: пока она писалась'))
  } finally {
    delete RESEARCH.inspect
  }
})
void test('a refused spec of an amendment is an event without a form', async () => {
  const run = await started()
  const ask = join(run.built.runDir, 'ask-01.md')
  await writeAsk(ask)
  await answer(run, { action: 'ask', questions_path: ask })
  const spec = await writeSpec(run)
  await run.controller.amend('task', 'новая редакция')
  await settle(run.controller)
  await answer(run, { action: 'spec', spec_path: spec.path, sha256: '0'.repeat(64) })
  assert.equal(outcome(run), undefined)
  assert.equal(run.controller.snapshot.prompts.length, 1)
  assert.equal(turns(run).length, 3)
  assert.ok(lastTurn(run).includes('Спека по поправке не прошла проверку регламента'))
})
void test('answers during an amendment keep their turn from its spec', async () => {
  const run = await started()
  const ask = join(run.built.runDir, 'ask-01.md')
  await writeAsk(ask)
  await answer(run, { action: 'ask', questions_path: ask })
  const spec = await writeSpec(run)
  await run.controller.amend('task', 'новая редакция')
  await settle(run.controller)
  run.built.ui.script.push('1. A')
  await run.controller.showPrompts()
  await settle(run.controller)
  assert.equal(turns(run).length, 2)
  await answer(run, { action: 'spec', spec_path: spec.path, sha256: spec.sha256 })
  assert.equal(outcome(run), undefined)
  assert.equal(turns(run).length, 3)
  assert.ok(lastTurn(run).includes('ask-01.md – они записаны в decisions.md'))
  await answer(run, { action: 'spec', spec_path: spec.path, sha256: spec.sha256 })
  assert.deepEqual(outcome(run)?.spec, spec)
})
void test('reports during an amendment keep their turn from its spec', async () => {
  const run = await started()
  const inquiry = await writeInquiry(run, 1)
  RESEARCH.inspect = {
    start: async (ctx, action, paths) => {
      await ctx.request({
        role: 'scout',
        model: WORKER,
        template: { stage: 'inspection', name: 'scout-facts' },
        data: { inquiry_path: action.inquiry_path ?? '', facts_path: paths.facts },
        purpose: 'test:scout'
      })
      return { kind: 'working', data: {} }
    },
    onAnswer: async () => ({ kind: 'done', event: 'Отчёты инспекции готовы.' })
  }
  await answer(run, { action: 'inspect', mode: 'main', inquiry_path: inquiry })
  const scout = run.built.subagents.lastRun()
  const spec = await writeSpec(run)
  await run.controller.amend('task', 'новая редакция')
  await settle(run.controller)
  const amend = run.built.subagents.lastRun()
  run.built.subagents.complete(scout, json({ status: 'DONE', summary: 'готово' }))
  await settle(run.controller)
  assert.equal(turns(run).length, 2)
  const value = { action: 'spec', spec_path: spec.path, sha256: spec.sha256 }
  run.built.subagents.complete(amend, json(value))
  await settle(run.controller)
  assert.equal(outcome(run), undefined)
  assert.equal(turns(run).length, 3)
  assert.ok(lastTurn(run).includes('Отчёты инспекции готовы.'))
  await answer(run, value)
  assert.deepEqual(outcome(run)?.spec, spec)
})
void test('an amendment that waited for the stage comes after its start', async () => {
  const built = await buildRun({ setup: validSetup(), worktree: true })
  const run = { built, controller: built.controller(STAGES) }
  run.controller.start()
  await run.controller.amend('task', 'новая редакция')
  await run.controller.begin({}, 'inspection')
  await settle(run.controller)
  assert.equal(turns(run).length, 1)
  assert.ok(lastTurn(run).includes('Архитектор: исследование, вопросы и спека'))
  const spec = await writeSpec(run)
  await answer(run, { action: 'spec', spec_path: spec.path, sha256: spec.sha256 })
  assert.deepEqual(outcome(run)?.spec, spec)
  const amends = run.controller.snapshot.amends
  assert.deepEqual(amends.map((text) => text.endsWith(': новая редакция')), [true])
})
void test('a spec of an amendment after a held spec waits for the answers', async () => {
  const run = await started()
  RESEARCH.inspect = instant([])
  await answeredDuringTurn(run)
  const ask = join(run.built.runDir, 'ask-02.md')
  await writeAsk(ask)
  await answer(run, { action: 'ask', questions_path: ask })
  const spec = await writeSpec(run)
  await answer(run, { action: 'spec', spec_path: spec.path, sha256: spec.sha256 })
  assert.equal(turns(run).length, 3)
  await run.controller.amend('task', 'новая редакция')
  await settle(run.controller)
  await answer(run, { action: 'spec', spec_path: spec.path, sha256: spec.sha256 })
  assert.equal(outcome(run), undefined)
  assert.equal(turns(run).length, 4)
  run.built.ui.script.push('1. A')
  await run.controller.showPrompts()
  await settle(run.controller)
  assert.equal(turns(run).length, 5)
  const last = lastTurn(run)
  assert.ok(last.includes('ask-02.md – они записаны в decisions.md'))
  assert.ok(last.includes('Спека по поправке не принята: нет ответов на вопросы ask-02'))
  assert.ok(!last.includes('пришли события выше'))
  await answer(run, { action: 'spec', spec_path: spec.path, sha256: spec.sha256 })
  assert.deepEqual(outcome(run)?.spec, spec)
})
// A run saved before the question file was checked waits on the form of step missing.
for (const file of ['empty', 'missing', 'valid', 'other turn']) {
  void test(`a retry of the consultation with the ${file} question file`, async () => {
    const run = await started()
    const question = join(run.built.runDir, 'consult-01.md')
    const other = join(run.built.runDir, 'consult-02.md')
    await writeFile(question, '# Вопрос\n')
    await answer(run, { action: 'consult', question_path: question })
    assert.equal(run.controller.snapshot.prompts.length, 1)
    if (file === 'empty') await writeFile(question, ' \n')
    if (file === 'missing') await rm(question)
    if (file === 'other turn') {
      await writeFile(other, '# Вопрос другого хода\n')
      await reopenWith(run, other)
    }
    const log: string[] = []
    RESEARCH.consult = instant(log)
    try {
      run.built.ui.script.push('Повторить')
      await run.controller.showPrompts()
      await settle(run.controller)
    } finally {
      delete RESEARCH.consult
    }
    assert.equal(turns(run).length, 2)
    if (file === 'valid') {
      assert.deepEqual(log, ['start'])
      return
    }
    assert.deepEqual(log, [], 'no reviewer starts')
    const problems: Record<string, string> = {
      empty: `файл вопроса консультации ${question} пуст`,
      missing: `нет файла вопроса консультации ${question}`,
      'other turn': `question_path ${other}: ожидался ${question}`
    }
    assert.ok(lastTurn(run).includes('Ответ не прошёл проверку регламента'))
    assert.ok(lastTurn(run).includes(problems[file]))
    const data = run.controller.snapshot.stage?.data as Record<string, unknown>
    assert.equal(data.step, 'architect')
    assert.equal(data.blocked, undefined)
  })
}
