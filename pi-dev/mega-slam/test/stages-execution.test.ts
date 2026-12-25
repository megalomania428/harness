// cspell:ignore спека
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import {
  chmod, mkdtemp, readdir, readFile, rm, symlink, writeFile
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { RpcError } from '../src/core/rpc.ts'
import type { RunController } from '../src/core/run.ts'
import { writeReplaceDiff } from '../src/spec-files.ts'
import type { ExecutionData } from '../src/stages/execution/executor.ts'
import { executionStage } from '../src/stages/execution/index.ts'
import { git, initRepo, write } from './helpers.ts'
import { buildRun, json, validSetup, type BuiltRun } from './run-builder.ts'
// Lets the queue of the controller and the forms outside it run to rest.
async function settle (controller: RunController): Promise<void> {
  for (let round = 0; round < 30; round++) {
    await controller.idle()
    await new Promise((resolve) => setImmediate(resolve))
  }
}
const EXECUTORS = [
  { id: 'fake/worker', thinking: 'medium' }, { id: 'fake/lead', thinking: 'high' }
]
interface ExecutionRun {
  built: BuiltRun
  controller: RunController
  wtDir: string
  spec: { path: string, sha256: string }
}
// A run at the approved spec v01 in a git work tree; its attachments add new.txt and
// replace README.md, unless replace is false, and with binary also logo.bin; the diff of
// full replacements is the one the reviewers saw.
async function executionRun (
  { binary = false, replace = true } = {}
): Promise<ExecutionRun> {
  const built = await buildRun({
    stage: { id: 'execution', data: {} },
    setup: validSetup({ models: { ...validSetup().models, executor: EXECUTORS } }),
    worktree: true,
    spec: { version: 1, text: '# Спека\n', approved: true }
  })
  const wtDir = built.state.worktree?.wtDir ?? ''
  await initRepo(wtDir)
  const files = join(built.runDir, 'spec-v01-files')
  if (replace) await write(join(files, 'README.md'), 'readme, new\n')
  await write(join(files, 'new.txt'), 'new\n')
  if (binary) {
    await write(join(wtDir, 'logo.bin'), Buffer.from([0, 1]))
    await write(join(files, 'logo.bin'), Buffer.from([0, 2]))
  }
  await writeReplaceDiff(wtDir, files, join(built.runDir, 'spec-v01-replace.diff'))
  const controller = built.controller({ execution: executionStage })
  controller.start()
  return { built, controller, wtDir, spec: built.spec ?? { path: '', sha256: '' } }
}
function stageData (controller: RunController): ExecutionData {
  return controller.snapshot.stage?.data as ExecutionData
}
async function ledger (built: BuiltRun): Promise<string> {
  return await readFile(join(built.runDir, 'ledger.md'), 'utf8')
}
async function assignments (built: BuiltRun, model: string): Promise<string[]> {
  return (await readdir(built.runDir)).filter((name) =>
    name.startsWith('assignment-executor-3-') && name.endsWith(`-${model}.md`))
}
function done (built: BuiltRun, n: string): string {
  return json({
    status: 'DONE',
    summary: 'done',
    report_path: join(built.runDir, `report-executor-${n}.md`)
  })
}
// A report and a log the report check accepts.
async function writeReport (built: BuiltRun, n: string): Promise<void> {
  await write(join(built.runDir, `report-executor-${n}.md`),
    `# Отчёт\n- logs-executor-${n}/01-test.log\n`)
  await write(join(built.runDir, `logs-executor-${n}`, '01-test.log'),
    'host /wt npm test\nok\nrc=0\n')
}
void test('the executor gets the approved spec, its answer a snapshot', async () => {
  const { built, controller, wtDir, spec } = await executionRun()
  await controller.begin(spec, 'execution')
  await settle(controller)
  const call = built.subagents.calls[0]
  assert.equal(call.method, 'spawn')
  assert.equal(call.id, 'mega-slam-executor')
  assert.ok(call.text.includes(join(built.runDir, 'spec-v01-files/')))
  assert.ok(call.text.includes(join(built.runDir, 'report-executor-01.md')))
  assert.ok(call.text.includes(
    'Запуск исполнителя: первый, базу вложений регламент сверил перед ним.'))
  assert.equal((await assignments(built, 'worker')).length, 1)
  assert.ok(existsSync(join(built.runDir, 'logs-executor-01')))
  const t0 = stageData(controller).t0
  assert.ok((await ledger(built)).includes(`снимок T0: ${t0}`))
  await write(join(wtDir, 'README.md'), 'readme, new\n')
  await write(join(wtDir, 'new.txt'), 'new\n')
  await writeReport(built, '01')
  built.subagents.complete(call.runId ?? '', done(built, '01'))
  await settle(controller)
  const data = stageData(controller)
  assert.equal(data.step, 'architect')
  assert.equal(data.run.answer?.status, 'DONE')
  assert.deepEqual(data.run.attachments, [])
  assert.notEqual(data.run.snapshot, t0)
  assert.equal(data.run.diff, join(built.runDir, 'diff-01.patch'))
  assert.equal(data.run.round, undefined)
  const bundle = await readFile(join(built.runDir, 'diff-01.patch'), 'utf8')
  assert.ok(bundle.includes('new.txt'))
  assert.equal(controller.snapshot.phase, 'stage')
  assert.ok((await ledger(built)).includes(
    'отчёт исполнителя 01 проверен, ждёт проверки архитектором'))
  controller.close()
})
void test('a refused report goes back to the executor, then to the human', async () => {
  const { built, controller, wtDir, spec } = await executionRun()
  await controller.begin(spec, 'execution')
  await settle(controller)
  await write(join(wtDir, 'README.md'), 'readme, new\n')
  await write(join(wtDir, 'new.txt'), 'new\n')
  built.subagents.complete(built.subagents.lastRun(), done(built, '01'))
  await settle(controller)
  const back = built.subagents.calls.at(-1)
  assert.equal(built.subagents.calls.length, 2)
  assert.equal(back?.method, 'resume')
  assert.ok(back?.text.includes('Регламент вернул ответ: отчёт противоречит артефактам.'))
  const report = join(built.runDir, 'report-executor-01.md')
  assert.ok(back?.text.includes(`нет файла отчёта ${report}`))
  assert.equal(stageData(controller).step, 'executor')
  assert.equal(stageData(controller).run.returns, 1)
  const refused = 'отчёт исполнителя 01 не прошёл проверку (1 подряд)'
  assert.ok((await ledger(built)).includes(refused))
  built.ui.script.push('Вернуть исполнителю ещё раз', 'исправь')
  for (let turn = 0; turn < 3; turn++) {
    built.subagents.complete(built.subagents.lastRun(), done(built, '01'))
    await settle(controller)
  }
  assert.ok(built.ui.shown.some((title) =>
    title.startsWith('Отчёт исполнителя 01 4 раза подряд не прошёл проверку')))
  assert.equal(built.subagents.calls.length, 5)
  const again = built.subagents.calls.at(-1)
  assert.ok(again?.text.includes('Комментарий пользователя: исправь'))
  assert.equal(stageData(controller).run.returns, 0)
  await writeReport(built, '01')
  built.subagents.complete(built.subagents.lastRun(), done(built, '01'))
  await settle(controller)
  assert.equal(stageData(controller).step, 'architect')
  assert.ok((await ledger(built)).includes(
    'отчёт исполнителя 01 проверен, ждёт проверки архитектором'))
  controller.close()
})
void test('a file or a dead link in place of the logs directory goes back', async () => {
  const places: Record<string, (logs: string) => Promise<void>> = {
    file: async (logs) => { await write(logs, 'not a directory\n') },
    'dead link': async (logs) => { await symlink(`${logs}-gone`, logs) }
  }
  for (const [kind, place] of Object.entries(places)) {
    const { built, controller, spec } = await executionRun()
    await controller.begin(spec, 'execution')
    await settle(controller)
    const logs = join(built.runDir, 'logs-executor-01')
    await rm(logs, { recursive: true })
    await place(logs)
    built.subagents.complete(built.subagents.lastRun(), done(built, '01'))
    await settle(controller)
    const back = built.subagents.calls.at(-1)
    assert.equal(built.subagents.calls.length, 2, kind)
    assert.equal(back?.method, 'resume', kind)
    assert.ok(back?.text.includes(`нет каталога логов ${logs}`), kind)
    assert.equal(stageData(controller).step, 'executor', kind)
    controller.close()
  }
})
void test('each answer of a launch keeps only its own round bundle', async () => {
  const { built, controller, wtDir, spec } = await executionRun()
  await controller.begin(spec, 'execution')
  await settle(controller)
  await write(join(wtDir, 'extra.txt'), 'extra\n')
  built.subagents.complete(built.subagents.lastRun(), done(built, '01'))
  await settle(controller)
  assert.equal(stageData(controller).run.round, undefined)
  await rm(join(wtDir, 'extra.txt'))
  built.subagents.complete(built.subagents.lastRun(), done(built, '01'))
  await settle(controller)
  const second = stageData(controller)
  assert.equal(second.run.snapshot, second.t0)
  assert.equal(second.run.round, join(built.runDir, 'diff-02-round.patch'))
  built.subagents.complete(built.subagents.lastRun(), done(built, '01'))
  await settle(controller)
  const third = stageData(controller)
  assert.equal(third.run.diff, join(built.runDir, 'diff-03.patch'))
  assert.equal(third.run.round, undefined)
  assert.equal(third.run.returns, 3)
  controller.close()
})
void test('an attachment missing after the run is recorded', async () => {
  const { built, controller, wtDir, spec } = await executionRun()
  await controller.begin(spec, 'execution')
  await settle(controller)
  await write(join(wtDir, 'README.md'), 'readme, new\n')
  built.subagents.complete(built.subagents.lastRun(), done(built, '01'))
  await settle(controller)
  const attachments = stageData(controller).run.attachments ?? []
  assert.equal(attachments.length, 1)
  assert.ok(attachments[0].endsWith('  new.txt'))
  assert.ok((await ledger(built)).includes('вложения спеки расходятся'))
  controller.close()
})
void test('an attachments directory gone after the run is recorded', async () => {
  const { built, controller, wtDir, spec } = await executionRun()
  await controller.begin(spec, 'execution')
  await settle(controller)
  await write(join(wtDir, 'README.md'), 'readme, new\n')
  await write(join(wtDir, 'new.txt'), 'new\n')
  await rm(join(built.runDir, 'spec-v01-files'), { recursive: true })
  built.subagents.complete(built.subagents.lastRun(), done(built, '01'))
  await settle(controller)
  const attachments = stageData(controller).run.attachments ?? []
  assert.equal(attachments.length, 1)
  assert.ok(attachments[0].includes('spec-v01-files'))
  controller.close()
})
void test('an attachments directory changed in the run is recorded', async () => {
  const { built, controller, wtDir, spec } = await executionRun()
  await controller.begin(spec, 'execution')
  await settle(controller)
  await write(join(wtDir, 'README.md'), 'readme, new\n')
  await write(join(wtDir, 'new.txt'), 'new\n')
  await write(join(built.runDir, 'spec-v01-files', 'z.txt'), 'extra\n')
  built.subagents.complete(built.subagents.lastRun(), done(built, '01'))
  await settle(controller)
  const attachments = stageData(controller).run.attachments ?? []
  assert.equal(attachments.length, 1)
  assert.ok(attachments[0].endsWith('spec-v01-files changed in the run'))
  controller.close()
})
void test('an attachment removed in the run and not copied is recorded', async () => {
  const { built, controller, wtDir, spec } = await executionRun()
  await controller.begin(spec, 'execution')
  await settle(controller)
  await write(join(wtDir, 'README.md'), 'readme, new\n')
  await rm(join(built.runDir, 'spec-v01-files', 'new.txt'))
  built.subagents.complete(built.subagents.lastRun(), done(built, '01'))
  await settle(controller)
  const attachments = stageData(controller).run.attachments ?? []
  assert.equal(attachments.length, 2)
  assert.ok(attachments[0].endsWith('spec-v01-files changed in the run'))
  assert.ok(attachments[1].endsWith('  new.txt'))
  controller.close()
})
void test('an attachment behind a symbolic link after the run is recorded', async () => {
  const { built, controller, wtDir, spec } = await executionRun()
  await write(join(built.runDir, 'spec-v01-files', 'sub', 'x.txt'), 'x\n')
  await controller.begin(spec, 'execution')
  await settle(controller)
  await write(join(wtDir, 'README.md'), 'readme, new\n')
  await write(join(wtDir, 'new.txt'), 'new\n')
  const outside = await mkdtemp(join(tmpdir(), 'mega-slam-outside-'))
  await write(join(outside, 'x.txt'), 'x\n')
  await symlink(outside, join(wtDir, 'sub'))
  built.subagents.complete(built.subagents.lastRun(), done(built, '01'))
  await settle(controller)
  const attachments = stageData(controller).run.attachments ?? []
  assert.equal(attachments.length, 1)
  assert.ok(attachments[0].endsWith('  sub/x.txt'))
  controller.close()
  await rm(outside, { recursive: true, force: true })
})
void test('a new file holding its attachment already starts the executor', async () => {
  for (const replace of [true, false]) {
    const { built, controller, wtDir, spec } = await executionRun({ replace })
    await write(join(wtDir, 'new.txt'), 'new\n')
    await controller.begin(spec, 'execution')
    await settle(controller)
    assert.equal(built.subagents.calls.length, 1, String(replace))
    controller.close()
  }
})
void test('a labelled layout of the attachments starts no executor', async () => {
  const { built, controller, spec } = await executionRun()
  await write(join(built.runDir, 'spec-v01-replace', 'wt.diff'), '')
  await controller.begin(spec, 'execution')
  await settle(controller)
  assert.equal(built.subagents.calls.length, 0)
  assert.equal(controller.snapshot.phase, 'waiting')
  assert.ok((await ledger(built)).includes('labelled layout'))
  controller.close()
})
void test('a binary replacement starts the executor with a ledger note', async () => {
  const { built, controller, spec } = await executionRun({ binary: true })
  await controller.begin(spec, 'execution')
  await settle(controller)
  assert.equal(built.subagents.calls.length, 1)
  assert.ok((await ledger(built)).includes(
    'база двоичных замен сверена только по наличию: Binary files a/logo.bin'))
  controller.close()
})
void test('a spec changed since its approval starts no executor', async () => {
  const { built, controller, spec } = await executionRun()
  await writeFile(spec.path, '# Спека, правка\n')
  await controller.begin(spec, 'execution')
  await settle(controller)
  assert.equal(built.subagents.calls.length, 0)
  assert.equal(controller.snapshot.phase, 'waiting')
  assert.deepEqual(controller.snapshot.next, { id: 'execution', input: spec })
  assert.ok((await ledger(built)).includes('этап execution не начат: SHA256'))
  controller.close()
})
void test('an input that is not an approved spec of the run starts nothing', async () => {
  const outside = await mkdtemp(join(tmpdir(), 'mega-slam-outside-'))
  const inputs = (built: BuiltRun, spec: { path: string, sha256: string }): unknown[] => [
    undefined,
    { path: spec.path, sha256: 'x' },
    { path: join(outside, 'spec-v01.md'), sha256: spec.sha256 },
    { path: join(built.runDir, 'spec.md'), sha256: spec.sha256 },
    { path: join(built.runDir, 'spec-v02.md'), sha256: spec.sha256 }
  ]
  for (let index = 0; index < 5; index++) {
    const { built, controller, spec } = await executionRun()
    await controller.begin(inputs(built, spec)[index], 'execution')
    await settle(controller)
    assert.equal(built.subagents.calls.length, 0, String(index))
    assert.equal(controller.snapshot.phase, 'waiting', String(index))
    assert.ok((await ledger(built)).includes('этап execution не начат'), String(index))
    controller.close()
  }
  await rm(outside, { recursive: true, force: true })
})
void test('a work tree moved since the review starts no executor', async () => {
  const moves = [['README.md', 'readme, local\n'], ['new.txt', 'local\n']]
  for (const [name, text] of moves) {
    const { built, controller, wtDir, spec } = await executionRun()
    await write(join(wtDir, name), text)
    await controller.begin(spec, 'execution')
    await settle(controller)
    assert.equal(built.subagents.calls.length, 0, name)
    assert.equal(controller.snapshot.phase, 'waiting', name)
    assert.ok((await ledger(built)).includes('этап execution не начат'), name)
    controller.close()
  }
})
void test('a failed executor gives way to the next model, the last pauses', async () => {
  const { built, controller, spec } = await executionRun()
  await controller.begin(spec, 'execution')
  await settle(controller)
  for (let turn = 0; turn < 3; turn++) {
    built.subagents.complete(built.subagents.lastRun(), 'failed', { success: false })
    await settle(controller)
  }
  assert.equal((await assignments(built, 'lead')).length, 1)
  assert.equal(built.subagents.calls.at(-1)?.method, 'spawn')
  assert.equal(stageData(controller).run.n, '02')
  const replacement = built.subagents.calls.at(-1)?.text ?? ''
  assert.ok(replacement.includes('Запуск исполнителя: замена отказавшего ' +
    'исполнителя 01: сверка базы вложений в этом задании относится к первому ' +
    'запуску, перед заменой её не повторяли, и часть спеки может быть уже ' +
    'применена.'))
  assert.equal(controller.snapshot.paused, undefined)
  assert.equal(stageData(controller).last, stageData(controller).t0)
  for (let turn = 0; turn < 3; turn++) {
    built.subagents.complete(built.subagents.lastRun(), 'failed', { success: false })
    await settle(controller)
  }
  assert.notEqual(controller.snapshot.paused, undefined)
  assert.ok((await ledger(built)).includes('снимок после отказа исполнителя 02'))
  assert.ok((await ledger(built)).includes('резервных моделей нет'))
  controller.close()
})
void test('changes of a failed executor make the round of the next launch', async () => {
  const { built, controller, wtDir, spec } = await executionRun()
  await controller.begin(spec, 'execution')
  await settle(controller)
  await write(join(wtDir, 'new.txt'), 'new\n')
  for (let turn = 0; turn < 3; turn++) {
    built.subagents.complete(built.subagents.lastRun(), 'failed', { success: false })
    await settle(controller)
  }
  const moved = stageData(controller)
  assert.notEqual(moved.last, moved.t0)
  const note = `снимок после отказа исполнителя 01: ${moved.last}`
  assert.ok((await ledger(built)).includes(note))
  await write(join(wtDir, 'README.md'), 'readme, new\n')
  built.subagents.complete(built.subagents.lastRun(), done(built, '02'))
  await settle(controller)
  const data = stageData(controller)
  assert.equal(data.run.round, join(built.runDir, 'diff-01-round.patch'))
  const round = await readFile(join(built.runDir, 'diff-01-round.patch'), 'utf8')
  assert.ok(round.includes('README.md'))
  assert.ok(!round.includes('new.txt'))
  const bundle = await readFile(join(built.runDir, 'diff-01.patch'), 'utf8')
  assert.ok(bundle.includes('README.md'))
  assert.ok(bundle.includes('new.txt'))
  assert.deepEqual(data.run.attachments, [])
  controller.close()
})
async function failThrice (built: BuiltRun, controller: RunController): Promise<void> {
  for (let turn = 0; turn < 3; turn++) {
    built.subagents.complete(built.subagents.lastRun(), 'failed', { success: false })
    await settle(controller)
  }
}
void test('attachments made by a run that had none are recorded', async () => {
  for (const made of [false, true]) {
    const { built, controller, wtDir, spec } = await executionRun({ replace: false })
    await rm(join(built.runDir, 'spec-v01-files'), { recursive: true })
    await controller.begin(spec, 'execution')
    await settle(controller)
    assert.equal(stageData(controller).manifest, '', String(made))
    await write(join(wtDir, 'new.txt'), 'new\n')
    if (made) await write(join(built.runDir, 'spec-v01-files', 'new.txt'), 'new\n')
    built.subagents.complete(built.subagents.lastRun(), done(built, '01'))
    await settle(controller)
    const attachments = stageData(controller).run.attachments ?? []
    assert.equal(attachments.length, made ? 1 : 0, String(made))
    if (made) assert.ok(attachments[0].endsWith('spec-v01-files appeared in the run'))
    controller.close()
  }
})
void test('no next model for a declined launch or a pi-subagents error', async () => {
  for (const code of ['error', 'timeout'] as const) {
    const { built, controller, spec } = await executionRun()
    built.subagents.failNext = new RpcError(code, 'pi-subagents did not answer')
    await controller.begin(spec, 'execution')
    await settle(controller)
    if (code === 'timeout') {
      await controller.resume()
      await settle(controller)
      built.ui.script.push('2. Не запускать')
      await controller.showPrompts()
      await settle(controller)
    }
    assert.notEqual(controller.snapshot.paused, undefined, code)
    assert.equal(built.subagents.calls.length, 0, code)
    assert.equal((await assignments(built, 'lead')).length, 0, code)
    assert.equal(stageData(controller).run.n, '01', code)
    assert.ok((await ledger(built)).includes('это не отказ модели, замены нет'), code)
    if (code === 'error') {
      await controller.resume()
      await settle(controller)
      assert.equal(built.subagents.calls.at(-1)?.method, 'spawn')
      assert.equal((await assignments(built, 'lead')).length, 0)
    }
    controller.close()
  }
})
void test('an unreadable tree after a failed executor pauses for continue', async () => {
  const { built, controller, wtDir, spec } = await executionRun()
  await controller.begin(spec, 'execution')
  await settle(controller)
  // A nested repository without commits stops git add -A of the snapshot.
  const nested = join(wtDir, 'nested')
  await write(join(nested, 'x.txt'), 'x\n')
  git(nested, 'init', '-q')
  await failThrice(built, controller)
  const reason = controller.snapshot.paused?.reason ?? ''
  assert.notEqual(reason, '')
  assert.ok(!reason.startsWith('ошибка регламента'), reason)
  assert.ok((await ledger(built)).includes('снимок после отказа не сделан'))
  assert.equal((await assignments(built, 'lead')).length, 0)
  const calls = built.subagents.calls.length
  await rm(nested, { recursive: true, force: true })
  await controller.resume()
  await settle(controller)
  assert.equal(built.subagents.calls.length, calls + 1)
  assert.equal(controller.snapshot.paused, undefined)
  controller.close()
})
void test('a spec changed in a failed launch brings no next model', async () => {
  for (const change of ['edited', 'removed', 'unreadable', 'unreachable']) {
    const { built, controller, spec } = await executionRun()
    await controller.begin(spec, 'execution')
    await settle(controller)
    // The spec as a symbolic link to its own text behind a directory with no access.
    const locked = join(built.runDir, 'locked')
    if (change === 'removed') await rm(spec.path)
    else if (change === 'unreadable') await chmod(spec.path, 0o000)
    else if (change === 'unreachable') {
      await write(join(locked, 'spec.md'), await readFile(spec.path))
      await rm(spec.path)
      await symlink(join(locked, 'spec.md'), spec.path)
      await chmod(locked, 0o000)
    } else await writeFile(spec.path, '# Спека, правка\n')
    await failThrice(built, controller)
    if (change === 'unreachable') await chmod(locked, 0o755)
    const reason = controller.snapshot.paused?.reason ?? ''
    assert.notEqual(reason, '', change)
    assert.ok(!reason.startsWith('ошибка регламента'), reason)
    assert.equal((await assignments(built, 'lead')).length, 0, change)
    assert.ok((await ledger(built)).includes('изменена после одобрения, замены нет'),
      change)
    controller.close()
  }
})
