// cspell:ignore спека спеки ревью ревьюер ревьюеру ревьюера ревьюером ревьюеров
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, mkdir, readFile, rm, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import type { ModelChoice } from '../src/core/models.ts'
import type { Question } from '../src/core/questions.ts'
import { RpcError } from '../src/core/rpc.ts'
import type { RunController } from '../src/core/run.ts'
import type { AmendAction, StageContext } from '../src/core/stage.ts'
import { specReviewStage, type SpecReviewData } from '../src/stages/spec-review/index.ts'
import { write } from './helpers.ts'
import { buildRun, json, validSetup, type BuiltRun } from './run-builder.ts'
// Lets the queue of the controller and the forms outside it run to rest.
async function settle (controller: RunController): Promise<void> {
  for (let round = 0; round < 30; round++) {
    await controller.idle()
    await new Promise((resolve) => setImmediate(resolve))
  }
}
const WARN = '1. [WARN] src/a.ts:1 – повтор теряет данные; свойство: данные ' +
  'сохраняются; область: любой повтор\n'
const APPROVED = 'APPROVED\nПроверены сценарии повтора – не срабатывают.\n'
// Three reviewers, two of one model part told apart by the level.
const THREE: ModelChoice[] = [
  { id: 'fake/worker', thinking: 'medium' },
  { id: 'fake/lead', thinking: 'high' },
  { id: 'fake/lead', thinking: 'medium' }
]
interface ReviewRun {
  built: BuiltRun
  controller: RunController
}
// A run that enters stage 2 with the ready spec v01 and one summary of facts; prepare
// adds files of the run before the entry.
async function reviewRun (
  reviewers?: ModelChoice[], prepare?: (built: BuiltRun) => Promise<void>
): Promise<ReviewRun> {
  const setup = reviewers === undefined
    ? validSetup()
    : validSetup({ models: { ...validSetup().models, reviewer: reviewers } })
  const built = await buildRun({
    stage: { id: 'spec-review', data: {} },
    setup,
    worktree: true,
    spec: { version: 1, text: '# Спека\n' }
  })
  await write(join(built.runDir, 'facts-01.md'), '# Факты\n')
  await prepare?.(built)
  const controller = built.controller({ 'spec-review': specReviewStage })
  controller.start()
  await controller.begin({
    spec: built.spec, presence: { threshold: 3, rounds: 0 }
  }, 'spec-review')
  await settle(controller)
  return { built, controller }
}
function stageData (controller: RunController): SpecReviewData {
  return controller.snapshot.stage?.data as SpecReviewData
}
function files (built: BuiltRun, name: string): { plan: string, review: string } {
  return {
    plan: join(built.runDir, `plan-reviewer-2-01-${name}.md`),
    review: join(built.runDir, `review-2-01-${name}.md`)
  }
}
async function ledger (built: BuiltRun): Promise<string> {
  return await readFile(join(built.runDir, 'ledger.md'), 'utf8')
}
// The options of every select of the run, which FakeUi does not keep.
function options (built: BuiltRun): string[][] {
  const seen: string[][] = []
  const ui = built.ui.context.ui
  const select = ui.select.bind(ui)
  ui.select = async (title: string, items: string[]) => {
    seen.push(items)
    return await select(title, items)
  }
  return seen
}
async function answer (
  built: BuiltRun, runId: string, name: string, verdict: string, text: string
): Promise<void> {
  const paths = files(built, name)
  await write(paths.plan, '# План\n')
  await write(paths.review, text)
  built.subagents.complete(runId, json({ verdict, path: paths.review }))
}
void test('a refused remarks file goes back to the same session', async () => {
  const { built, controller } = await reviewRun()
  const [worker, lead] = built.subagents.calls
  assert.equal(built.subagents.calls.length, 2)
  assert.equal(worker.method, 'spawn')
  assert.equal(worker.id, 'mega-slam-reviewer')
  assert.ok(worker.text.includes(files(built, 'worker').plan))
  assert.ok(worker.text.includes(files(built, 'worker').review))
  assert.ok(worker.text.includes(`\`${join(built.runDir, 'facts-01.md')}\``))
  assert.ok(lead.text.includes(files(built, 'lead').review))
  await answer(built, lead.runId ?? '', 'lead', 'REVISE', 'REVISE\nтолько текст\n')
  await settle(controller)
  const back = built.subagents.calls.at(-1)
  assert.equal(built.subagents.calls.length, 3)
  assert.equal(back?.method, 'resume')
  assert.equal(back?.id, `session-${lead.runId ?? ''}`)
  assert.ok(back?.text.startsWith(
    'Регламент вернул ответ: файлы ревью не прошли проверку.'))
  assert.equal(stageData(controller).reviewers[1].returns, 1)
  await answer(built, worker.runId ?? '', 'worker', 'REVISE', `REVISE\n${WARN}`)
  await settle(controller)
  assert.equal(stageData(controller).step, 'review')
  await answer(built, built.subagents.lastRun(), 'lead', 'APPROVED', APPROVED)
  await settle(controller)
  const data = stageData(controller)
  assert.equal(data.step, 'architect')
  assert.ok(built.subagents.calls.at(-1)?.text.includes(
    join(built.runDir, 'remarks-2-01.md')))
  assert.deepEqual(data.db.remarks.map((remark) => remark.id),
    ['review-2-01-worker.md:1'])
  const remarks = await readFile(join(built.runDir, 'remarks-2-01.md'), 'utf8')
  assert.ok(remarks.includes('review-2-01-worker.md:1 [WARN]'))
  assert.ok((await ledger(built)).includes('замечания раунда 01 собраны'))
  controller.close()
})
void test('a missing plan goes back three times, then to the human', async () => {
  const { built, controller } = await reviewRun()
  const paths = files(built, 'worker')
  await write(paths.review, APPROVED)
  built.ui.script.push('Вернуть ревьюеру ещё раз', 'проверь план')
  let runId = built.subagents.calls[0].runId ?? ''
  for (let turn = 0; turn < 4; turn++) {
    built.subagents.complete(runId, json({ verdict: 'APPROVED', path: paths.review }))
    await settle(controller)
    runId = built.subagents.lastRun()
  }
  assert.ok(built.ui.shown.some((title) => title.startsWith(
    'Файл замечаний ревьюера worker 4 раза подряд не прошёл проверку')))
  assert.equal(built.subagents.calls.length, 6)
  const again = built.subagents.calls.at(-1)
  assert.ok(again?.text.includes(`нет плана ${paths.plan} или он пуст`))
  assert.ok(again?.text.includes('Комментарий пользователя: проверь план'))
  assert.equal(stageData(controller).reviewers[0].returns, 0)
  assert.equal(stageData(controller).reviewers[0].state, 'working')
  controller.close()
})
void test('BLOCKED goes to the human, and a repeat sets the files aside', async () => {
  const { built, controller } = await reviewRun()
  const paths = files(built, 'worker')
  built.ui.script.push('Повторить этим ревьюером', 'спека в комплекте',
    'Повторить этим ревьюером', '')
  // The reviewer may answer BLOCKED before it can write a plan.
  await write(paths.review, 'BLOCKED\nНет файла спеки.\n')
  built.subagents.complete(built.subagents.calls[0].runId ?? '',
    json({ verdict: 'BLOCKED', path: paths.review }))
  await settle(controller)
  assert.ok(built.ui.shown.includes('Ревьюер worker ответил BLOCKED: Нет файла спеки.'))
  assert.ok(existsSync(join(built.runDir, 'review-2-01-worker-blocked.md')))
  assert.ok(!existsSync(join(built.runDir, 'plan-reviewer-2-01-worker-blocked.md')))
  assert.ok(!existsSync(paths.review))
  const again = built.subagents.calls.at(-1)
  assert.equal(again?.method, 'resume')
  assert.ok(again?.text.startsWith('Регламент повторяет ревью после BLOCKED'))
  assert.ok(again?.text.includes('Дополнение пользователя: спека в комплекте'))
  assert.equal(stageData(controller).reviewers[0].state, 'working')
  await answer(built, built.subagents.lastRun(), 'worker', 'BLOCKED',
    'BLOCKED\nНет файла фактов.\n')
  await settle(controller)
  assert.ok(existsSync(join(built.runDir, 'review-2-01-worker-blocked-2.md')))
  assert.ok(existsSync(join(built.runDir, 'plan-reviewer-2-01-worker-blocked.md')))
  assert.equal(stageData(controller).reviewers[0].state, 'working')
  controller.close()
})
void test('exclusion is offered only while two other reviewers remain', async () => {
  const two = await reviewRun()
  const offered = options(two.built)
  two.built.ui.script.push('Исключить из раунда')
  await answer(two.built, two.built.subagents.calls[0].runId ?? '', 'worker', 'BLOCKED',
    'BLOCKED\nНет файла спеки.\n')
  await settle(two.controller)
  assert.deepEqual(offered, [['Повторить этим ревьюером', 'Отложить']])
  assert.equal(stageData(two.controller).reviewers[0].state, 'blocked')
  assert.ok(!(await ledger(two.built)).includes('исключил'))
  two.controller.close()
  const three = await reviewRun(THREE)
  const all = options(three.built)
  three.built.ui.script.push('Исключить из раунда')
  await answer(three.built, three.built.subagents.calls[0].runId ?? '', 'worker',
    'BLOCKED', 'BLOCKED\nНет файла спеки.\n')
  await settle(three.controller)
  assert.deepEqual(all,
    [['Повторить этим ревьюером', 'Исключить из раунда', 'Отложить']])
  assert.equal(stageData(three.controller).reviewers[0].state, 'excluded')
  assert.ok((await ledger(three.built)).includes('исключил'))
  three.controller.close()
})
void test('the assignment names the diff of full replacements and spaced paths',
  async () => {
    const { built, controller } = await reviewRun(undefined, async (run) => {
      const wtDir = run.state.worktree?.wtDir ?? ''
      await write(join(wtDir, 'a.txt'), 'old\n')
      await write(join(run.runDir, 'spec-v01-files', 'a.txt'), 'new\n')
      const doc = join(run.root, 'docs dir', 'plan.md')
      await write(doc, '# План\n')
      const named = join(run.root, 'list:7')
      await write(named, '# Список\n')
      await write(join(run.runDir, 'task.md'),
        `# Задание\n\nсм. \`${doc}:12\` и \`${named}\`\n`)
    })
    const diff = join(built.runDir, 'spec-v01-replace.diff')
    assert.ok((await readFile(diff, 'utf8')).includes('+new'))
    const text = built.subagents.calls[0].text
    assert.ok(text.includes(diff))
    assert.ok(text.includes(`\`${join(built.root, 'docs dir', 'plan.md')}\``))
    assert.ok(text.includes(`\`${join(built.root, 'list:7')}\``))
    controller.close()
  })
void test('a reviewer the core gave up on drops out unless fewer than two remain',
  async () => {
    const { built, controller } = await reviewRun(THREE)
    assert.deepEqual(stageData(controller).reviewers.map((item) => item.name),
      ['worker', 'lead-high', 'lead-medium'])
    const giveUp = async (first: string): Promise<void> => {
      let runId = first
      for (let turn = 0; turn < 4; turn++) {
        built.subagents.complete(runId, 'без ответа')
        await settle(controller)
        runId = built.subagents.lastRun()
      }
    }
    await giveUp(built.subagents.calls[0].runId ?? '')
    assert.equal(stageData(controller).reviewers[0].state, 'failed')
    assert.equal(controller.snapshot.paused, undefined)
    await giveUp(built.subagents.calls[1].runId ?? '')
    assert.equal(stageData(controller).reviewers[1].state, 'working')
    assert.notEqual(controller.snapshot.paused, undefined)
    assert.ok((await ledger(built)).includes(
      'работающих ревьюеров раунда меньше двух – пауза прогона'))
    controller.close()
  })
void test('a diff of other attachments stops the entry', async () => {
  const { built, controller } = await reviewRun(undefined, async (run) => {
    await write(join(run.state.worktree?.wtDir ?? '', 'a.txt'), 'old\n')
    await write(join(run.runDir, 'spec-v01-files', 'a.txt'), 'new\n')
    await write(join(run.runDir, 'spec-v01-replace.diff'), 'stale\n')
  })
  assert.equal(built.subagents.calls.length, 0)
  assert.notEqual(controller.snapshot.paused, undefined)
  assert.ok((await ledger(built)).includes('не совпадает с полными заменами'))
  assert.equal(await readFile(join(built.runDir, 'spec-v01-replace.diff'), 'utf8'),
    'stale\n')
  controller.close()
})
void test('a reference that cannot be checked does not stop the entry', async () => {
  const long = `/${'x'.repeat(300)}/plan.md`
  const closed = { dir: '', file: '' }
  const { built, controller } = await reviewRun(undefined, async (run) => {
    closed.dir = join(run.root, 'closed')
    closed.file = join(closed.dir, 'plan.md')
    await write(closed.file, '# План\n')
    await write(join(run.root, 'open.md'), '# План\n')
    await write(join(run.runDir, 'task.md'), `# Задание\n\nсм. \`${long}\`, ` +
      `\`${closed.file}:3\` и \`${join(run.root, 'open.md')}\`\n`)
    await chmod(closed.dir, 0o000)
  })
  await chmod(closed.dir, 0o700)
  assert.equal(controller.snapshot.paused, undefined)
  assert.equal(built.subagents.calls.length, 2)
  const text = built.subagents.calls[0].text
  assert.ok(text.includes(`\`${join(built.root, 'open.md')}\``))
  assert.ok(!text.includes(long))
  // Root reads the closed directory all the same.
  assert.equal(text.includes(`\`${closed.file}\``), process.getuid?.() === 0)
  controller.close()
})
void test('an error of pi-subagents pauses the run and keeps the reviewer',
  async () => {
    const { built, controller } = await reviewRun(THREE, async (run) => {
      run.subagents.failNext = new RpcError('error', 'boom')
    })
    const sent = (name: string): number => built.subagents.calls.filter((call) =>
      call.text.includes(files(built, name).review)).length
    assert.equal(sent('worker'), 0)
    assert.equal(stageData(controller).reviewers[0].state, 'working')
    assert.notEqual(controller.snapshot.paused, undefined)
    assert.ok((await ledger(built)).includes(
      'отказал – pi-subagents: boom; это не отказ ревьюера – пауза прогона'))
    await controller.resume()
    await settle(controller)
    assert.equal(sent('worker'), 1)
    assert.equal(controller.snapshot.paused, undefined)
    const lead = built.subagents.calls.find((call) =>
      call.text.includes(files(built, 'lead-high').review))
    built.subagents.failNext = new RpcError('error', 'boom')
    await answer(built, lead?.runId ?? '', 'lead-high', 'REVISE',
      'REVISE\nтолько текст\n')
    await settle(controller)
    const back = (): number => built.subagents.calls.filter((call) =>
      call.method === 'resume' && call.text.startsWith('Регламент вернул ответ')).length
    assert.equal(back(), 0)
    assert.equal(stageData(controller).reviewers[1].state, 'working')
    assert.notEqual(controller.snapshot.paused, undefined)
    await controller.resume()
    await settle(controller)
    assert.equal(back(), 1)
    assert.ok(stageData(controller).reviewers.every((item) => item.state === 'working'))
    controller.close()
  })
void test('a launch the human declined pauses the run and keeps the reviewer',
  async () => {
    const { built, controller } = await reviewRun(THREE, async (run) => {
      run.subagents.failNext = new RpcError('timeout', 'pi-subagents did not answer')
    })
    assert.ok((controller.snapshot.paused?.reason ?? '').includes('неизвестен исход'))
    await controller.resume()
    await settle(controller)
    built.ui.script.push('2. Не запускать')
    await controller.showPrompts()
    await settle(controller)
    assert.equal(stageData(controller).reviewers[0].state, 'working')
    assert.notEqual(controller.snapshot.paused, undefined)
    assert.ok((await ledger(built)).includes(
      'отказал – запуск отменён человеком; это не отказ ревьюера – пауза прогона'))
    controller.close()
  })
// Ends round 1 with one WARN remark of worker, so the architect turn is out.
async function collectedRun (): Promise<ReviewRun> {
  const run = await reviewRun()
  const [worker, lead] = run.built.subagents.calls
  await answer(run.built, worker.runId ?? '', 'worker', 'REVISE', `REVISE\n${WARN}`)
  await settle(run.controller)
  await answer(run.built, lead.runId ?? '', 'lead', 'APPROVED', APPROVED)
  await settle(run.controller)
  return run
}
function decide (built: BuiltRun, value: unknown): void {
  built.subagents.complete(built.subagents.lastRun(), json(value))
}
const REMARK = 'review-2-01-worker.md:1'
const ACCEPT = {
  id: REMARK,
  decision: 'accept',
  reason: 'повтор теряет данные',
  property: 'повтор сохраняет данные',
  scope: 'любой повтор'
}
const V2 = '# Спека v2\n'
const V2_SHA = createHash('sha256').update(V2).digest('hex')
void test('accepted decisions and a new version reach the base and criteria.md',
  async () => {
    const { built, controller } = await collectedRun()
    const spec = join(built.runDir, 'spec-v02.md')
    await write(spec, V2)
    decide(built, {
      decisions: [ACCEPT], next: { action: 'spec', spec_path: spec, sha256: V2_SHA }
    })
    await settle(controller)
    const data = stageData(controller)
    assert.equal(data.step, 'recheck')
    assert.deepEqual(data.spec, { path: spec, sha256: V2_SHA })
    assert.equal(data.db.remarks[0].status, 'accepted')
    assert.equal(await readFile(join(built.runDir, 'criteria.md'), 'utf8'),
      `K01. повтор сохраняет данные; любой повтор; ${REMARK}\n`)
    assert.ok(existsSync(join(built.runDir, 'spec-v02-changes.diff')))
    const log = await ledger(built)
    assert.ok(log.includes(`версия спеки: ${spec} ${V2_SHA}`))
    assert.ok(log.includes('решения раунда 01 применены, версия spec-v02.md принята'))
    controller.close()
  })
// An amendment goes out to the architect while the round goes on; the turn on the
// remarks of the round comes behind it.
async function heldRun (): Promise<ReviewRun & { amend: string }> {
  const run = await reviewRun()
  const [worker, lead] = run.built.subagents.calls
  await run.controller.amend('task', 'новая редакция')
  await settle(run.controller)
  const amend = run.built.subagents.lastRun()
  await answer(run.built, worker.runId ?? '', 'worker', 'REVISE', `REVISE\n${WARN}`)
  await settle(run.controller)
  await answer(run.built, lead.runId ?? '', 'lead', 'APPROVED', APPROVED)
  await settle(run.controller)
  return { ...run, amend }
}
void test('a turn of the architect waits behind an amendment and names the next version',
  async () => {
    const { built, controller, amend } = await heldRun()
    assert.equal(stageData(controller).architect.held, true)
    const calls = built.subagents.calls.length
    const spec = join(built.runDir, 'spec-v02.md')
    await write(spec, V2)
    const action = { action: 'spec', spec_path: spec, sha256: V2_SHA }
    built.subagents.complete(amend, json(action))
    await settle(controller)
    const data = stageData(controller)
    assert.equal(data.spec.path, spec)
    assert.equal(data.architect.held, undefined)
    assert.ok(built.subagents.calls.length > calls)
    const turn = built.subagents.calls.at(-1)?.text ?? ''
    assert.ok(turn.includes(join(built.runDir, 'spec-v03.md')))
    assert.equal(await readFile(spec, 'utf8'), V2)
    controller.close()
  })
void test('a turn held behind an amendment goes out after none', async () => {
  const { built, controller, amend } = await heldRun()
  assert.equal(stageData(controller).architect.held, true)
  const calls = built.subagents.calls.length
  built.subagents.complete(amend, json({ action: 'none', reason: 'поправка учтена' }))
  await settle(controller)
  assert.equal(stageData(controller).architect.held, undefined)
  // The amendment names spec-v02.md too: the last call has to be another one.
  assert.ok(built.subagents.calls.length > calls)
  assert.notEqual(built.subagents.lastRun(), amend)
  const turn = built.subagents.calls.at(-1)?.text ?? ''
  assert.ok(turn.includes(join(built.runDir, 'spec-v02.md')))
  controller.close()
})
void test('a turn held behind an amendment goes out after stop, fix or a failed version',
  async () => {
    for (const kind of ['stop', 'fix', 'spec']) {
      const { built, controller, amend } = await heldRun()
      assert.equal(stageData(controller).architect.held, true, kind)
      const spec = join(built.runDir, 'spec-v02.md')
      const actions: Record<string, unknown> = {
        stop: { action: 'stop', reason: 'ждать следующей поправки' },
        fix: { action: 'fix', fix_spec_path: join(built.runDir, 'fix-spec-01.md') },
        // spec-v02.md is not written, so the version fails the checks.
        spec: { action: 'spec', spec_path: spec, sha256: V2_SHA }
      }
      const calls = built.subagents.calls.length
      built.subagents.complete(amend, json(actions[kind]))
      await settle(controller)
      assert.equal(stageData(controller).architect.held, undefined, kind)
      assert.ok(built.subagents.calls.length > calls, kind)
      assert.notEqual(built.subagents.lastRun(), amend, kind)
      assert.ok(built.subagents.calls.at(-1)?.text.includes(spec), kind)
      controller.close()
    }
  })
void test('a consultation names the facts of the turns since the version came',
  async () => {
    const { built, controller } = await collectedRun()
    const facts = join(built.runDir, 'facts-2-01.md')
    await write(facts, '# Факты хода\n')
    const late = join(built.runDir, 'facts-2-100.md')
    await write(late, '# Факты сотого хода\n')
    const reject = {
      id: REMARK, decision: 'reject', reason: 'сценарий нереален', disputable: true
    }
    decide(built, { decisions: [reject], next: { action: 'none' } })
    await settle(controller)
    assert.equal(stageData(controller).step, 'consult')
    assert.ok(built.subagents.calls.at(-1)?.text.includes(facts))
    assert.ok(built.subagents.calls.at(-1)?.text.includes(late))
    controller.close()
  })
void test('an answer that fails the checks applies nothing and goes back', async () => {
  const { built, controller } = await collectedRun()
  const turn = built.subagents.calls.at(-1)
  decide(built, { decisions: [], next: { action: 'none' } })
  await settle(controller)
  const back = built.subagents.calls.at(-1)
  assert.equal(back?.method, 'resume')
  assert.equal(back?.id, `session-${turn?.runId ?? ''}`)
  assert.ok(back?.text.startsWith('События регламента:'))
  assert.ok(back?.text.includes(`нет решения по ${REMARK} (open)`))
  decide(built, { decisions: [ACCEPT], next: { action: 'none' } })
  await settle(controller)
  assert.ok(built.subagents.calls.at(-1)?.text.includes('next = none, а принятые'))
  const spec = join(built.runDir, 'spec-v02.md')
  await write(spec, V2)
  await write(join(built.runDir, 'spec-v01.md'), '# Спека, правка\n')
  decide(built, {
    decisions: [ACCEPT], next: { action: 'spec', spec_path: spec, sha256: V2_SHA }
  })
  await settle(controller)
  assert.ok(built.subagents.calls.at(-1)?.text.includes(
    `прежняя версия ${join(built.runDir, 'spec-v01.md')} изменена`))
  const data = stageData(controller)
  assert.equal(data.architect.rejected, 3)
  assert.equal(data.db.remarks[0].status, 'open')
  assert.ok(!existsSync(join(built.runDir, 'criteria.md')))
  controller.close()
})
void test('run goes to the reviewers of the round and its results to the architect',
  async () => {
    const { built, controller } = await collectedRun()
    const request = join(built.runDir, 'run-2-01.md')
    await write(request, '# Прогнать тесты\n')
    decide(built, { decisions: [], next: { action: 'run', request_path: request } })
    await settle(controller)
    assert.equal(stageData(controller).step, 'research')
    const runs = built.subagents.calls.slice(-2)
    for (const [index, name] of ['worker', 'lead'].entries()) {
      const results = join(built.runDir, `run-2-01-${name}.md`)
      assert.ok(runs[index].text.includes(results))
      await write(results, '# Результаты\n')
      built.subagents.complete(runs[index].runId ?? '', json({ path: results }))
      await settle(controller)
    }
    const turn = built.subagents.calls.at(-1)
    assert.equal(stageData(controller).step, 'architect')
    assert.ok(turn?.text.startsWith('События регламента:'))
    assert.ok(turn?.text.includes(join(built.runDir, 'run-2-01-lead.md')))
    controller.close()
  })
// Runs run-2-01.md to its end; the reviewer named bad writes no results and answers
// until it drops out of the run.
async function ranRun (bad?: string): Promise<ReviewRun> {
  const run = await collectedRun()
  const { built, controller } = run
  const request = join(built.runDir, 'run-2-01.md')
  await write(request, '# Прогнать тесты\n')
  decide(built, { decisions: [], next: { action: 'run', request_path: request } })
  await settle(controller)
  const runs = built.subagents.calls.slice(-2)
  for (const [index, name] of ['worker', 'lead'].entries()) {
    const results = join(built.runDir, `run-2-01-${name}.md`)
    if (name !== bad) await write(results, '# Результаты\n')
    let runId = runs[index].runId ?? ''
    for (let left = name === bad ? 4 : 1; left > 0; left--) {
      built.subagents.complete(runId, json({ path: results }))
      await settle(controller)
      runId = built.subagents.lastRun()
    }
  }
  return run
}
async function specAnswer (built: BuiltRun): Promise<unknown> {
  const spec = join(built.runDir, 'spec-v02.md')
  await write(spec, V2)
  return {
    decisions: [ACCEPT], next: { action: 'spec', spec_path: spec, sha256: V2_SHA }
  }
}
void test('the answer after run passes only with a summary of every result',
  async () => {
    const { built, controller } = await ranRun()
    const facts = join(built.runDir, 'facts-2-01.md')
    assert.ok(built.subagents.calls.at(-1)?.text.includes(
      `в сводке ${facts} сослаться на каждый по имени файла`))
    const value = await specAnswer(built)
    decide(built, value)
    await settle(controller)
    assert.ok(built.subagents.calls.at(-1)?.text.includes(`нет сводки фактов ${facts}`))
    await write(facts, '# Сводка\n- run-2-01-worker.md\n')
    decide(built, value)
    await settle(controller)
    assert.ok(built.subagents.calls.at(-1)?.text.includes(
      `сводка ${facts} не ссылается на отчёты run-2-01-lead.md`))
    assert.equal(stageData(controller).db.remarks[0].status, 'open')
    assert.ok(!existsSync(join(built.runDir, 'criteria.md')))
    await write(facts, '# Сводка\n- run-2-01-worker.md\n- run-2-01-lead.md\n')
    decide(built, value)
    await settle(controller)
    assert.equal(stageData(controller).step, 'recheck')
    assert.equal(stageData(controller).db.remarks[0].status, 'accepted')
    controller.close()
  })
void test('the summary after run names only the results that passed', async () => {
  const { built, controller } = await ranRun('lead')
  const facts = join(built.runDir, 'facts-2-01.md')
  const turn = built.subagents.calls.at(-1)?.text ?? ''
  const [results, without] = turn.split('Без результатов:')
  assert.ok(without?.includes(join(built.runDir, 'run-2-01-lead.md')))
  const worker = join(built.runDir, 'run-2-01-worker.md')
  assert.ok(results.includes(`Результаты: ${worker};`))
  assert.ok(!results.includes(join(built.runDir, 'run-2-01-lead.md')))
  const value = await specAnswer(built)
  decide(built, value)
  await settle(controller)
  assert.ok(built.subagents.calls.at(-1)?.text.includes(`нет сводки фактов ${facts}`))
  await write(facts, '# Сводка\n- run-2-01-worker.md\n')
  decide(built, value)
  await settle(controller)
  assert.equal(stageData(controller).step, 'recheck')
  controller.close()
})
void test('a final none after the reviewed version changed in place goes back',
  async () => {
    const { built, controller } = await collectedRun()
    const reviewed = join(built.runDir, 'spec-v01.md')
    const value = {
      decisions: [{ id: REMARK, decision: 'reject', reason: 'не воспроизводится' }],
      next: { action: 'none' }
    }
    await write(reviewed, '# Спека, правка\n')
    decide(built, value)
    await settle(controller)
    assert.ok(built.subagents.calls.at(-1)?.text.includes(
      `прежняя версия ${reviewed} изменена`))
    assert.notEqual(stageData(controller).step, 'decided')
    assert.equal(stageData(controller).db.remarks[0].status, 'open')
    await write(reviewed, '# Спека\n')
    decide(built, value)
    await settle(controller)
    assert.equal(controller.snapshot.phase, 'waiting')
    assert.equal(controller.snapshot.next?.id, 'execution')
    const result = controller.snapshot.results['spec-review'] as
      SpecReviewData['spec'] & { db: SpecReviewData['db'] }
    assert.equal(result.path, built.spec?.path)
    assert.equal(result.sha256, built.spec?.sha256)
    assert.equal(result.db.remarks[0].status, 'rejected')
    controller.close()
  })
// Nothing of an answer applies: the base, criteria.md and the ledger line of decisions.
async function nothingApplied (
  built: BuiltRun, controller: RunController
): Promise<void> {
  assert.notEqual(stageData(controller).step, 'decided')
  assert.equal(stageData(controller).db.remarks[0].status, 'open')
  assert.ok(!existsSync(join(built.runDir, 'criteria.md')))
  assert.ok(!(await ledger(built)).includes('; причина: повтор теряет данные'))
}
void test('an answer spec with empty edits goes back, then a fresh diff is kept',
  async () => {
    const { built, controller } = await collectedRun()
    const value = await specAnswer(built)
    const edits = join(built.runDir, 'spec-v02-edits')
    const changes = join(built.runDir, 'spec-v02-changes.diff')
    await mkdir(edits)
    await write(changes, 'прежний ответ\n')
    decide(built, value)
    await settle(controller)
    assert.ok(built.subagents.calls.at(-1)?.text.includes(
      `изменения spec-v02.md не собрать: no files in ${edits}`))
    await nothingApplied(built, controller)
    await rm(edits, { recursive: true })
    decide(built, value)
    await settle(controller)
    assert.equal(stageData(controller).step, 'recheck')
    assert.ok(existsSync(join(built.runDir, 'criteria.md')))
    const text = await readFile(changes, 'utf8')
    assert.ok(!text.includes('прежний ответ'))
    assert.ok(text.includes('b/spec-v02.md'))
    controller.close()
  })
void test('an answer spec with attachments no diff takes goes back', async () => {
  const { built, controller } = await collectedRun()
  const value = await specAnswer(built)
  const files = join(built.runDir, 'spec-v02-files')
  await mkdir(join(files, 'wt', 'empty'), { recursive: true })
  decide(built, value)
  await settle(controller)
  assert.ok(built.subagents.calls.at(-1)?.text.includes(
    `${files} не годится для diff полных замен: empty directory`))
  await nothingApplied(built, controller)
  await rm(join(files, 'wt', 'empty'), { recursive: true })
  await write(join(built.runDir, 'target.md'), '# Цель\n')
  await symlink(join(built.runDir, 'target.md'), join(files, 'wt', 'a.md'))
  decide(built, value)
  await settle(controller)
  assert.ok(built.subagents.calls.at(-1)?.text.includes(
    `${files} не годится для diff полных замен: not a regular file`))
  await nothingApplied(built, controller)
  await rm(join(files, 'wt', 'a.md'))
  await write(join(files, 'wt', 'b\n.md'), '# Б\n')
  decide(built, value)
  await settle(controller)
  assert.ok(built.subagents.calls.at(-1)?.text.includes(
    `${files} не годится для diff полных замен: empty directory or bad name`))
  await nothingApplied(built, controller)
  controller.close()
})
void test('an answer spec with edits no diff takes goes back', async () => {
  const { built, controller } = await collectedRun()
  const value = await specAnswer(built)
  const edits = join(built.runDir, 'spec-v02-edits', 'wt')
  const refused = async (problem: string): Promise<void> => {
    decide(built, value)
    await settle(controller)
    assert.ok(built.subagents.calls.at(-1)?.text.includes(
      `изменения spec-v02.md не собрать: ${problem}`))
    await nothingApplied(built, controller)
  }
  await write(join(edits, 'a.md.md'), '# Правки\n')
  await mkdir(join(edits, 'empty'))
  await refused(`empty directory or bad name: ${join(edits, 'empty')}`)
  await rm(join(edits, 'empty'), { recursive: true })
  await write(join(built.runDir, 'target.md'), '# Цель\n')
  await symlink(join(built.runDir, 'target.md'), join(edits, 'b.md.md'))
  await refused(`not a regular file: ${join(edits, 'b.md.md')}`)
  await rm(join(edits, 'b.md.md'))
  await write(join(edits, 'c\n.md.md'), '# Правки\n')
  await refused(`empty directory or bad name: ${join(edits, 'c')}`)
  controller.close()
})
void test('a refused answer lists the problems of all its checks at once', async () => {
  const { built, controller } = await collectedRun()
  const spec = join(built.runDir, 'spec-v02.md')
  await write(spec, V2)
  decide(built, {
    // A duplicate goes back from decisionProblems, a missing K line from recordDecisions.
    decisions: [
      { ...ACCEPT, property: 'K05' },
      { id: REMARK, decision: 'reject', reason: 'не воспроизводится' }
    ],
    next: { action: 'spec', spec_path: spec, sha256: V2_SHA }
  })
  await settle(controller)
  const back = built.subagents.calls.at(-1)?.text ?? ''
  assert.ok(back.includes(`${REMARK}: решений несколько`))
  assert.ok(back.includes(`${REMARK}: в criteria.md нет K05`))
  assert.equal(stageData(controller).architect.rejected, 1)
  controller.close()
})
// Direct calls of the amendment hooks with a context of the ledger and the questions.
function contextOf (events: string[], asked: Question[][]): StageContext {
  return {
    state: { runDir: '/run', amends: [] },
    ledger: { event: async (text: string) => { events.push(text) } },
    ask: async (_title: string, questions: Question[]) => { asked.push(questions) }
  } as unknown as StageContext
}
async function settledBy (
  data: SpecReviewData, action: 'none' | 'stop', events: string[], asked: Question[][]
): Promise<SpecReviewData> {
  const handler = specReviewStage.onAmendSettled
  if (handler === undefined) throw new Error('этап без onAmendSettled')
  const step = await handler(contextOf(events, asked), data, action)
  if (step.kind !== 'continue') throw new Error(`шаг ${step.kind}`)
  return step.data as SpecReviewData
}
void test('a stop of an amendment holds the exit until the next amendment', async () => {
  const { controller } = await reviewRun()
  const data = stageData(controller)
  controller.close()
  const events: string[] = []
  const held = await settledBy(data, 'stop', events, [])
  assert.equal(held.step, 'review')
  assert.equal(held.cycle.stopped, true)
  assert.ok(events.includes(
    'этап 2: выход остановлен поправкой – ждёт следующей поправки'))
  assert.equal((await settledBy(held, 'none', events, [])).cycle.stopped, undefined)
  // After the quorum the stop keeps the stage on approved instead of its exit.
  const approved = await settledBy({ ...data, step: 'approved' }, 'stop', events, [])
  assert.equal(approved.step, 'approved')
  assert.equal(approved.cycle.stopped, true)
})
void test('a fix or a failed version of the next amendment lifts the stop', async () => {
  const { controller } = await reviewRun()
  const data = stageData(controller)
  controller.close()
  const held = await settledBy(data, 'stop', [], [])
  const handler = specReviewStage.onAmendAction
  if (handler === undefined) throw new Error('этап без onAmendAction')
  const actions: AmendAction[] = [
    { action: 'fix', fix_spec_path: '/run/fix-spec-01.md' },
    { action: 'spec', spec_path: '/run/spec-v09.md', sha256: '0'.repeat(64) }
  ]
  for (const action of actions) {
    const step = await handler(contextOf([], []), held, action)
    if (step.kind !== 'continue') throw new Error(`шаг ${step.kind}`)
    const next = step.data as SpecReviewData
    assert.equal(next.cycle.stopped, undefined, action.action)
    assert.equal(next.step, held.step, action.action)
  }
})
void test('a cycle left at the limit asks again after the next amendment', async () => {
  const { controller } = await reviewRun()
  const data = stageData(controller)
  controller.close()
  const left: SpecReviewData = {
    ...data, step: 'limit', cycle: { ...data.cycle, steps: 33, held: 'collected' }
  }
  const asked: Question[][] = []
  const again = await settledBy(left, 'none', [], asked)
  assert.equal(again.step, 'limit')
  assert.equal(again.cycle.asked, 'limit-2-33')
  assert.equal(asked[0][0].id, 'limit')
})
