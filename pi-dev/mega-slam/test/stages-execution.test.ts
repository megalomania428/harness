// cspell:ignore спека спеки доработчик доработчика доработчику
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import {
  chmod, mkdtemp, readdir, readFile, rm, symlink, writeFile
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { RpcError, type Completion } from '../src/core/rpc.ts'
import type { RunController } from '../src/core/run.ts'
import { loadState, saveState } from '../src/core/state.ts'
import { writeReplaceDiff } from '../src/spec-files.ts'
import type { ExecutionData } from '../src/stages/execution/executor.ts'
import { executionStage } from '../src/stages/execution/index.ts'
import { RESEARCH, type ResearchHandler } from '../src/stages/inspection/research.ts'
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
  { binary = false, replace = true, runRel = 'owner/repo/20990101-01-test' } = {}
): Promise<ExecutionRun> {
  const built = await buildRun({
    runRel,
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
    'запрос архитектору на проверку: исполнитель 01'))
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
    'запрос архитектору на проверку: исполнитель 01'))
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
void test('no check by the architect yet, no answer has a round bundle', async () => {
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
  assert.equal(second.run.diff, join(built.runDir, 'diff-02.patch'))
  assert.equal(second.run.round, undefined)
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
void test('changes of a failed executor stay in the next bundle', async () => {
  const { built, controller, wtDir, spec } = await executionRun()
  await controller.begin(spec, 'execution')
  await settle(controller)
  await write(join(wtDir, 'new.txt'), 'new\n')
  for (let turn = 0; turn < 3; turn++) {
    built.subagents.complete(built.subagents.lastRun(), 'failed', { success: false })
    await settle(controller)
  }
  const moved = stageData(controller)
  assert.equal(moved.last, moved.t0)
  assert.match(await ledger(built), /снимок после отказа исполнителя 01: [0-9a-f]{40}/)
  await write(join(wtDir, 'README.md'), 'readme, new\n')
  built.subagents.complete(built.subagents.lastRun(), done(built, '02'))
  await settle(controller)
  const data = stageData(controller)
  assert.equal(data.run.round, undefined)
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
  assert.ok(reason.startsWith('ошибка регламента'), reason)
  assert.equal((await assignments(built, 'lead')).length, 0)
  const calls = built.subagents.calls.length
  await rm(nested, { recursive: true, force: true })
  await controller.resume()
  await settle(controller)
  assert.equal(built.subagents.calls.length, calls + 1)
  assert.equal((await assignments(built, 'lead')).length, 1)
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
const ARCHITECT = 'architect/fake/lead:high'
function pendingRun (run: ExecutionRun, key: string): string {
  return run.built.state.agents[key]?.pending?.runId ?? ''
}
async function reply (
  run: ExecutionRun, key: string, value: unknown, extra: Partial<Completion> = {}
): Promise<void> {
  const text = typeof value === 'string' ? value : json(value)
  run.built.subagents.complete(pendingRun(run, key), text, extra)
  await settle(run.controller)
}
async function writeFix (run: ExecutionRun, n: number): Promise<string> {
  const path = join(run.built.runDir, `fix-spec-${String(n).padStart(2, '0')}.md`)
  await write(path, '# Спека исправлений\n')
  return path
}
// An amendment of the human and the action the architect answers it with.
async function amend (run: ExecutionRun, action: unknown): Promise<void> {
  await run.controller.amend('task', 'поправка')
  await settle(run.controller)
  await reply(run, ARCHITECT, action)
}
function architectTurns (run: ExecutionRun): string[] {
  return run.built.subagents.calls
    .filter((call) => call.method === 'spawn' || call.method === 'resume')
    .map((call) => call.text)
    .filter((text) => text.includes('# Архитектор: проверка результата'))
}
const EXECUTOR = 'executor/fake/worker:medium'
const FIXER = 'fixer/fake/worker:medium'
const FIXER_RESERVE = 'fixer/fake/lead:high'
const EXECUTOR_RESERVE = 'executor/fake/lead:high'
// The executor answers with a report and a log the report check accepts.
async function finish (
  run: ExecutionRun, status = 'DONE', n = '01'
): Promise<void> {
  await write(join(run.wtDir, 'README.md'), 'readme, new\n')
  await write(join(run.wtDir, 'new.txt'), 'new\n')
  await writeReport(run.built, n)
  await reply(run, EXECUTOR, json({
    status,
    summary: 'done',
    report_path: join(run.built.runDir, `report-executor-${n}.md`)
  }))
}
async function fixerDone (run: ExecutionRun, key = FIXER, n = '01'): Promise<void> {
  const dir = run.built.runDir
  const report = join(dir, `report-fixer-${n}.md`)
  await write(report, `# Отчёт\n- logs-fixer-${n}/01-test.log\n`)
  await write(join(dir, `logs-fixer-${n}`, '01-test.log'),
    'host /wt npm test\nok\nrc=0\n')
  await reply(run, key, json({
    status: 'DONE', summary: 'done', report_path: join(dir, `report-fixer-${n}.md`)
  }))
}
// The architect sends a spec of fixes to the simple fixer.
async function fixBy (run: ExecutionRun, n: number): Promise<void> {
  await reply(run, ARCHITECT, {
    result: 'fix',
    fix_spec_path: await writeFix(run, n),
    complexity: 'simple',
    feedback: 'недочёт',
    valve: 'README.md, запуски 01 и 02'
  })
  assert.ok((await ledger(run.built)).includes('клапан – README.md, запуски 01 и 02'))
}
// A run at the check of the first executor run by the architect.
async function checked (): Promise<ExecutionRun> {
  const run = await executionRun()
  await run.controller.begin(run.spec, 'execution')
  await settle(run.controller)
  await finish(run)
  return run
}
// The executor works, a spec of fixes of an amendment waits in the queue, then an
// amendment stops the executor: the architect checks the stopped run.
async function stoppedWithQueue (): Promise<ExecutionRun> {
  const run = await executionRun()
  await run.controller.begin(run.spec, 'execution')
  await settle(run.controller)
  await amend(run, { action: 'fix', fix_spec_path: await writeFix(run, 1) })
  await amend(run, { action: 'stop', reason: 'стоп' })
  await reply(run, EXECUTOR, '', { success: false, interrupted: true })
  return run
}
// The executor works and an amendment stops it with no queue: the architect checks the
// stopped run.
async function stoppedWithoutQueue (): Promise<ExecutionRun> {
  const run = await executionRun()
  await run.controller.begin(run.spec, 'execution')
  await settle(run.controller)
  await amend(run, { action: 'stop', reason: 'стоп' })
  await reply(run, EXECUTOR, '', { success: false, interrupted: true })
  return run
}
async function writeQuestions (path: string): Promise<void> {
  const options = [{ value: 'a', label: 'A' }]
  const questions = [{ id: 'q1', question: 'Как быть?', options }]
  const body = JSON.stringify({ questions })
  await write(path, `# Вопросы\n\n\`\`\`json\n${body}\n\`\`\`\n`)
}
const INSTANT: ResearchHandler = {
  start: async () => ({ kind: 'done', event: 'Отчёты инспекции готовы.' }),
  onAnswer: async () => ({ kind: 'done', event: 'Отчёты инспекции готовы.' })
}
// Answers of the architect on the check of a stopped run that apply nothing yet.
const UNAPPLIED: Record<string, (run: ExecutionRun) => Promise<void>> = {
  'a refused answer': async (run) => {
    await reply(run, ARCHITECT, {
      result: 'fix',
      fix_spec_path: join(run.built.runDir, 'nope.md'),
      complexity: 'simple',
      feedback: 'недочёт'
    })
  },
  'a research action': async (run) => {
    const inquiry = join(run.built.runDir, 'inquiry-3-01.md')
    await write(inquiry, '# Вопросы к инспекции\n')
    await reply(run, ARCHITECT, { action: 'inspect', mode: 'all', inquiry_path: inquiry })
  },
  'an action without a handler': async (run) => {
    const question = join(run.built.runDir, 'consult-3-01.md')
    await write(question, '# Вопрос\n')
    const real = RESEARCH.consult
    delete RESEARCH.consult
    try {
      await reply(run, ARCHITECT, { action: 'consult', question_path: question })
    } finally {
      RESEARCH.consult = real
    }
    run.built.ui.script.push('Вернуть архитектору без этого действия')
    await run.controller.showPrompts()
    await settle(run.controller)
  },
  'questions of the human': async (run) => {
    const ask = join(run.built.runDir, 'ask-3-01.md')
    await writeQuestions(ask)
    await reply(run, ARCHITECT, { action: 'ask', questions_path: ask })
    run.built.ui.script.push('1. A')
    await run.controller.showPrompts()
    await settle(run.controller)
  }
}
void test('a stopped run is checked again before the queue goes', async () => {
  const real = RESEARCH.inspect
  RESEARCH.inspect = INSTANT
  try {
    for (const [way, unapplied] of Object.entries(UNAPPLIED)) {
      const run = await stoppedWithQueue()
      assert.equal(architectTurns(run).length, 1, way)
      await unapplied(run)
      const data = stageData(run.controller)
      assert.equal(data.step, 'architect', way)
      assert.equal(data.run.stopped, true, way)
      assert.equal(data.check?.fixerRuns, 0, way)
      assert.equal(data.check?.queued?.length, 1, way)
      const turns = architectTurns(run)
      assert.equal(turns.length, 2, way)
      assert.ok(turns[1].includes('Запуск остановлен поправкой: исполнитель 01'), way)
      assert.ok(!(await ledger(run.built)).includes('запуск доработчика'), way)
      await reply(run, ARCHITECT, { result: 'accept' })
      const next = stageData(run.controller)
      assert.equal(next.step, 'executor', way)
      assert.equal(next.run.fix?.path, join(run.built.runDir, 'fix-spec-01.md'), way)
      assert.equal(next.run.stopped, undefined, way)
      assert.equal(next.check?.queued?.length, 0, way)
      run.controller.close()
    }
  } finally {
    RESEARCH.inspect = real
  }
})
void test('a stopped run without a queue gets the event on every turn', async () => {
  const real = RESEARCH.inspect
  RESEARCH.inspect = INSTANT
  const said = 'Запуск остановлен поправкой: исполнитель 01'
  try {
    for (const [way, unapplied] of Object.entries(UNAPPLIED)) {
      const run = await stoppedWithoutQueue()
      assert.equal(architectTurns(run).length, 1, way)
      await unapplied(run)
      const data = stageData(run.controller)
      assert.equal(data.run.stopped, true, way)
      const turns = architectTurns(run)
      assert.equal(turns.length, 2, way)
      assert.ok(turns[0].includes(said), way)
      assert.ok(turns[1].includes(said), way)
      run.controller.close()
    }
  } finally {
    RESEARCH.inspect = real
  }
  const back = await stoppedWithoutQueue()
  await reply(back, ARCHITECT, { result: 'return', feedback: 'расхождение' })
  assert.equal(stageData(back.controller).run.stopped, undefined)
  await finish(back)
  const turns = architectTurns(back)
  assert.equal(turns.length, 2)
  assert.ok(!turns[1].includes(said))
  assert.ok(!turns[1].includes('не сверял'))
  back.controller.close()
})
void test('return or fix settles a stopped run, then the queue goes', async () => {
  const back = await stoppedWithQueue()
  await reply(back, ARCHITECT, { result: 'return', feedback: 'расхождение' })
  const resumed = back.built.subagents.calls.at(-1)
  assert.equal(resumed?.method, 'resume')
  assert.ok(resumed?.text.includes('Архитектор вернул работу'))
  assert.equal(stageData(back.controller).run.fix, undefined)
  assert.equal(stageData(back.controller).run.stopped, undefined)
  await finish(back)
  const fixer = stageData(back.controller)
  assert.equal(fixer.step, 'executor')
  assert.equal(fixer.run.fix?.path, join(back.built.runDir, 'fix-spec-01.md'))
  back.controller.close()
  const fix = await stoppedWithQueue()
  await fixBy(fix, 2)
  const data = stageData(fix.controller)
  assert.equal(data.run.fix?.path, join(fix.built.runDir, 'fix-spec-02.md'))
  assert.equal(data.check?.queued?.length, 1)
  fix.controller.close()
})
void test('the check of a stopped run says the regulation compared nothing', async () => {
  const stopped = await stoppedWithQueue()
  const [first] = architectTurns(stopped)
  for (const part of ['Регламент отчёт и логи этого запуска не сверял',
    'проверки спеки могли не запускаться', 'считать их выполненными нельзя']) {
    assert.ok(first.includes(part), part)
  }
  stopped.controller.close()
  const ordinary = await checked()
  const [turn] = architectTurns(ordinary)
  assert.equal(architectTurns(ordinary).length, 1)
  assert.ok(turn.includes('Регламент уже сверил статус, отчёт, логи'))
  assert.ok(!turn.includes('не сверял'))
  ordinary.controller.close()
})
// The architect returns the work with the limit of the rounds reached and the human
// stops the cycle, or leaves the question open.
async function limited (open = false): Promise<ExecutionRun> {
  const run = await checked()
  const check = stageData(run.controller).check
  assert.ok(check !== undefined)
  check.rounds = check.limit
  await reply(run, ARCHITECT, { result: 'return', feedback: 'расхождение' })
  assert.equal(stageData(run.controller).step, 'limit')
  assert.equal(run.controller.snapshot.prompts.length, 1)
  if (open) return run
  run.built.ui.script.push('2. Остановить: цикл доработки ждёт')
  await run.controller.showPrompts()
  await settle(run.controller)
  assert.equal(stageData(run.controller).step, 'limit')
  assert.equal(stageData(run.controller).check?.asked, undefined)
  return run
}
void test('an amendment note reaches the architect after a refused limit', async () => {
  const amendments = (run: ExecutionRun): Record<string, [unknown, string]> => ({
    'a new spec': [{
      action: 'spec', spec_path: run.spec.path, sha256: run.spec.sha256
    }, 'Новая версия спеки на этапе 3 неприменима'],
    'a refused spec of fixes': [{
      action: 'fix', fix_spec_path: join(run.built.runDir, 'nope.md')
    }, 'Спека исправлений по поправке не прошла проверку регламента']
  })
  for (const name of Object.keys(amendments(await executionRun()))) {
    const run = await limited()
    const [action, note] = amendments(run)[name]
    assert.equal(architectTurns(run).length, 1, name)
    await amend(run, action)
    const turns = architectTurns(run)
    assert.equal(turns.length, 2, name)
    assert.ok(turns[1].includes(note), name)
    assert.equal(stageData(run.controller).step, 'architect', name)
    await reply(run, ARCHITECT, { result: 'return', feedback: 'ещё раз' })
    assert.equal(stageData(run.controller).step, 'limit', name)
    assert.equal(run.controller.snapshot.prompts.length, 1, name)
    assert.notEqual(stageData(run.controller).check?.asked, undefined, name)
    run.controller.close()
  }
})
void test('an amendment note waits while the limit question is open', async () => {
  const run = await limited(true)
  await amend(run, {
    action: 'spec', spec_path: run.spec.path, sha256: run.spec.sha256
  })
  const data = stageData(run.controller)
  assert.equal(data.step, 'limit')
  assert.equal(architectTurns(run).length, 1)
  assert.equal(data.check?.events.length, 1)
  assert.ok(data.check?.events[0].includes('Новая версия спеки'))
  run.controller.close()
})
void test('the round bundle starts at the latest check', async () => {
  const returned = await checked()
  await fixBy(returned, 1)
  await write(join(returned.wtDir, 'fixed.txt'), 'fixed\n')
  await reply(returned, FIXER, json({
    status: 'DONE',
    summary: 'done',
    report_path: join(returned.built.runDir, 'report-fixer-01.md')
  }))
  assert.equal(stageData(returned.controller).step, 'executor')
  assert.equal(stageData(returned.controller).run.returns, 1)
  await fixerDone(returned)
  const first = stageData(returned.controller)
  assert.equal(first.step, 'architect')
  assert.equal(first.run.diff, join(returned.built.runDir, 'diff-03.patch'))
  assert.equal(first.run.round, join(returned.built.runDir, 'diff-03-round.patch'))
  const round = await readFile(first.run.round ?? '', 'utf8')
  assert.ok(round.includes('fixed.txt') && !round.includes('new.txt'))
  const whole = await readFile(first.run.diff ?? '', 'utf8')
  assert.ok(whole.includes('fixed.txt') && whole.includes('new.txt'))
  returned.controller.close()
  const replaced = await checked()
  await fixBy(replaced, 1)
  await write(join(replaced.wtDir, 'fixed.txt'), 'fixed\n')
  await failThrice(replaced.built, replaced.controller)
  assert.equal(stageData(replaced.controller).run.n, '02')
  await write(join(replaced.wtDir, 'extra.txt'), 'extra\n')
  await fixerDone(replaced, FIXER_RESERVE, '02')
  const second = stageData(replaced.controller)
  assert.equal(second.step, 'architect')
  assert.equal(second.diffs, 2)
  assert.equal(second.run.round, join(replaced.built.runDir, 'diff-02-round.patch'))
  const kept = await readFile(second.run.round ?? '', 'utf8')
  assert.ok(kept.includes('fixed.txt') && kept.includes('extra.txt'))
  assert.ok(!kept.includes('new.txt'))
  replaced.controller.close()
})
void test('a status other than DONE reaches the architect past a queue', async () => {
  for (const status of ['BLOCKED', 'NEEDS_CONTEXT', 'DONE_WITH_CONCERNS', 'DONE']) {
    const run = await executionRun()
    await run.controller.begin(run.spec, 'execution')
    await settle(run.controller)
    await amend(run, { action: 'fix', fix_spec_path: await writeFix(run, 1) })
    await finish(run, status)
    const data = stageData(run.controller)
    assert.equal(data.step, 'executor', status)
    assert.equal(data.run.fix?.path, join(run.built.runDir, 'fix-spec-01.md'), status)
    assert.equal(architectTurns(run).length, 0, status)
    await fixerDone(run, FIXER_RESERVE)
    const [turn] = architectTurns(run)
    assert.equal(architectTurns(run).length, 1, status)
    const note = `закончил со статусом ${status}`
    if (status === 'DONE') {
      assert.ok(!turn.includes('закончил со статусом'), status)
    } else {
      assert.ok(turn.includes(`Запуск исполнителя 01 ${note}, отчёт ` +
        join(run.built.runDir, 'report-executor-01.md')), status)
    }
    run.controller.close()
  }
})
void test('a replacing model gets the return of the architect', async () => {
  const executor = await checked()
  await reply(executor, ARCHITECT,
    { result: 'return', feedback: 'РАСХОЖДЕНИЕ-ИСПОЛНИТЕЛЯ' })
  assert.equal(stageData(executor.controller).run.returned, 'РАСХОЖДЕНИЕ-ИСПОЛНИТЕЛЯ')
  await failThrice(executor.built, executor.controller)
  const spawn = executor.built.subagents.calls.at(-1)
  assert.equal(spawn?.method, 'spawn')
  assert.equal(stageData(executor.controller).run.n, '02')
  assert.ok(spawn?.text.includes('РАСХОЖДЕНИЕ-ИСПОЛНИТЕЛЯ'))
  assert.ok(spawn?.text.includes('Архитектор вернул работу прежней модели'))
  assert.ok(spawn?.text.includes(join(executor.built.runDir, 'report-executor-02.md')))
  await writeReport(executor.built, '02')
  await reply(executor, EXECUTOR_RESERVE, done(executor.built, '02'))
  assert.equal(stageData(executor.controller).step, 'architect')
  assert.equal(stageData(executor.controller).run.returned, undefined)
  executor.controller.close()
  const fixer = await checked()
  await fixBy(fixer, 1)
  await fixerDone(fixer)
  await reply(fixer, ARCHITECT, { result: 'return', feedback: 'РАСХОЖДЕНИЕ-ДОРАБОТЧИКА' })
  await failThrice(fixer.built, fixer.controller)
  const again = fixer.built.subagents.calls.at(-1)
  assert.equal(again?.method, 'spawn')
  assert.equal(stageData(fixer.controller).run.n, '02')
  assert.ok(again?.text.includes('РАСХОЖДЕНИЕ-ДОРАБОТЧИКА'))
  assert.ok(again?.text.includes(join(fixer.built.runDir, 'report-fixer-02.md')))
  fixer.controller.close()
  const plain = await executionRun()
  await plain.controller.begin(plain.spec, 'execution')
  await settle(plain.controller)
  await failThrice(plain.built, plain.controller)
  const spawned = plain.built.subagents.calls.at(-1)?.text ?? ''
  assert.ok(spawned !== '' && !spawned.includes('Архитектор вернул работу'))
  plain.controller.close()
})
// The check at the answer never lets such a path through, so only a saved run holds it.
async function reopenWith (run: ExecutionRun, path: string): Promise<void> {
  const saved = await loadState(run.built.runDir)
  const data = saved.stage?.data as ExecutionData
  const blocked = data.check?.blocked
  assert.ok(blocked !== undefined)
  blocked.question_path = path
  await saveState(saved)
  run.controller.close()
  run.built.state = saved
  run.controller = run.built.controller({ execution: executionStage }, {}, saved)
  run.controller.start()
  await run.controller.reconcile()
  await settle(run.controller)
}
// A run saved before the question file was checked waits on the form of step missing.
for (const file of ['empty', 'missing', 'valid', 'other turn']) {
  void test(`a retry of the check consultation, the ${file} question file`, async () => {
    const run = await checked()
    const question = join(run.built.runDir, 'consult-3-01.md')
    const other = join(run.built.runDir, 'consult-3-02.md')
    await write(question, '# Вопрос\n')
    const real = RESEARCH.consult
    delete RESEARCH.consult
    try {
      await reply(run, ARCHITECT, { action: 'consult', question_path: question })
      assert.equal(stageData(run.controller).step, 'missing')
    } finally {
      RESEARCH.consult = real
    }
    if (file === 'empty') await write(question, ' \n')
    if (file === 'missing') await rm(question)
    if (file === 'other turn') {
      await write(other, '# Вопрос другого хода\n')
      await reopenWith(run, other)
    }
    run.built.ui.script.push('Повторить')
    await run.controller.showPrompts()
    await settle(run.controller)
    const data = stageData(run.controller)
    const reviewers = run.built.subagents.calls
      .filter((call) => call.text.includes('consult-3-01-'))
    if (file === 'valid') {
      assert.equal(data.step, 'research')
      assert.equal(reviewers.length, 2)
    } else {
      assert.equal(data.step, 'architect')
      assert.equal(data.check?.blocked, undefined)
      assert.equal(reviewers.length, 0, 'no reviewer starts')
      const problems: Record<string, string> = {
        empty: `файл вопроса консультации ${question} пуст`,
        missing: `нет файла вопроса консультации ${question}`,
        'other turn': `question_path ${other}: ожидался ${question}`
      }
      const turns = architectTurns(run)
      assert.equal(turns.length, 2)
      assert.ok(turns[1].includes('Ответ не прошёл проверку регламента'))
      assert.ok(turns[1].includes(problems[file]))
    }
    run.controller.close()
  })
}
// The consultation the architect asks for by its turn, answered by both reviewers; the
// assignments the reviewers got.
async function consulted (run: ExecutionRun, turn: string): Promise<string[]> {
  const question = join(run.built.runDir, `consult-3-${turn}.md`)
  await write(question, '# Вопрос\n')
  const before = run.built.subagents.calls.length
  await reply(run, ARCHITECT, { action: 'consult', question_path: question })
  const texts = run.built.subagents.calls.slice(before).map((call) => call.text)
  for (const [name, key] of [['worker', 'worker:medium'], ['lead', 'lead:high']]) {
    const path = join(run.built.runDir, `consult-3-${turn}-${name}.md`)
    await write(path, 'довод\n')
    await reply(run, `reviewer/fake/${key}`, { path })
  }
  return texts
}
void test('a consultation keeps whole paths of a run directory with ", "', async () => {
  const run = await executionRun({ runRel: 'owner/repo/20990101-01-a, b' })
  const dir = run.built.runDir
  await write(join(dir, 'spec-v01-edits', 'edit.txt'), 'edit\n')
  await run.controller.begin(run.spec, 'execution')
  await settle(run.controller)
  await finish(run)
  const set = (stem: string): string[] =>
    ['.md', '-files/', '-edits/', '-replace.diff']
      .map((part) => `\`${dir}/${stem}${part}\``)
  const spec = set('spec-v01')
  const check = async (turn: string, extra: string[]): Promise<void> => {
    const texts = await consulted(run, turn)
    assert.equal(texts.length, 2)
    for (const text of texts) {
      for (const path of [...spec, ...extra]) {
        assert.ok(text.includes(path), `turn ${turn} has ${path}`)
      }
    }
  }
  await check('01', [])
  await write(join(dir, 'fix-spec-01-files', 'fixed.txt'), 'fixed\n')
  await write(join(dir, 'fix-spec-01-edits', 'edit.txt'), 'edit\n')
  await write(join(dir, 'fix-spec-01-replace.diff'), '')
  await fixBy(run, 1)
  await write(join(run.wtDir, 'fixed.txt'), 'fixed\n')
  await fixerDone(run)
  await check('03', set('fix-spec-01'))
  run.controller.close()
})
