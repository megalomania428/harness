// cspell:ignore спека спеки ревью ревьюер ревьюеру ревьюера ревьюером ревьюеров
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { chmod, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import type { ModelChoice } from '../src/core/models.ts'
import { RpcError } from '../src/core/rpc.ts'
import type { RunController } from '../src/core/run.ts'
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
  assert.equal(data.step, 'collected')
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
