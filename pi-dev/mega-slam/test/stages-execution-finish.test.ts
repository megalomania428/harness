// cspell:ignore коммит коммита коммите спека спеки прогоне расходится
// cspell:ignore закоммичен закоммичены gitlink cacheinfo punatrq
import assert from 'node:assert/strict'
import { chmod, readFile, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { commitProject } from '../src/commit.ts'
import type { Completion } from '../src/core/rpc.ts'
import type { RunController } from '../src/core/run.ts'
import { loadState } from '../src/core/state.ts'
import { writeReviewBundle } from '../src/review-bundle.ts'
import { snapshotTree } from '../src/snapshot.ts'
import type { ExecutionData } from '../src/stages/execution/executor.ts'
import type { FinalData } from '../src/stages/execution/final.ts'
import { executionStage } from '../src/stages/execution/index.ts'
import { architectState } from '../src/stages/spec-review/architect.ts'
import { cycleState } from '../src/stages/spec-review/cycle.ts'
import type { RoundReviewer } from '../src/stages/spec-review/index.ts'
import { git, initRepo, tempDir, withEnv, write } from './helpers.ts'
import { MODEL, buildRun, json, validSetup, type BuiltRun } from './run-builder.ts'
const EXECUTOR = 'executor/fake/worker:medium'
const ARCHITECT = 'architect/fake/lead:high'
const MODERATOR = `moderator/${MODEL}`
const NONE = { action: 'none', reason: 'дальше' }
interface Run {
  built: BuiltRun
  controller: RunController
  wtDir: string
  head: string
  snapshot: string
}
async function settle (controller: RunController): Promise<void> {
  for (let round = 0; round < 30; round++) {
    await controller.idle()
    await new Promise((resolve) => setImmediate(resolve))
  }
}
function reviewer (name: string, model: string): RoundReviewer {
  return {
    model,
    name,
    plan: '',
    review: `/nowhere/review-4-01-${name}.md`,
    purpose: `execution:final:01:${name}`,
    state: 'done',
    returns: 0,
    verdict: 'APPROVED'
  }
}
// A run the final review has passed with an added, a changed and a deleted file. With
// a full check behind it the moderator writes the message, otherwise the executor makes
// the check.
// "reverted" is a run whose work only took a change made before T0 back, "left" one with
// a tracked, a new and a deleted file changed before T0 that the work does not touch.
// "prepare" adds to the start of the run, "work" to what the run has done.
async function start (
  step: 'committing' | 'full-check' = 'committing', before?: 'reverted' | 'left',
  prepare?: (wtDir: string) => Promise<void>, work?: (wtDir: string) => Promise<void>
): Promise<Run> {
  const reverted = before === 'reverted'
  const committing = step === 'committing'
  const built = await buildRun({
    stage: { id: 'execution', data: {} },
    setup: validSetup(),
    worktree: true,
    spec: { version: 1, text: '# Спека\n', approved: true },
    agents: [committing
      ? {
          role: 'moderator',
          model: MODEL,
          running: {
            purpose: 'execution:commit:1',
            template: { stage: 'execution', name: 'moderator-commit' }
          }
        }
      : {
          role: 'executor',
          model: 'fake/worker:medium',
          running: {
            purpose: 'execution:full-check:02',
            template: { stage: 'execution', name: 'executor-check' }
          }
        }]
  })
  const { worktree } = built.state
  assert.ok(worktree !== undefined && built.spec !== undefined)
  const wtDir = worktree.wtDir
  await initRepo(wtDir,
    {
      'README.md': 'readme\n',
      'gone.txt': 'gone\n',
      'kept.txt': 'kept\n',
      'old.txt': 'old\n'
    })
  git(wtDir, 'checkout', '-q', '-b', worktree.branch)
  await prepare?.(wtDir)
  const head = git(wtDir, 'rev-parse', 'HEAD')
  worktree.head = head
  if (reverted) {
    await write(join(wtDir, 'README.md'), 'changed before\n')
    await write(join(wtDir, 'left.txt'), 'left\n')
  }
  if (before === 'left') {
    await write(join(wtDir, 'kept.txt'), 'changed before\n')
    await write(join(wtDir, 'left.txt'), 'left\n')
    await rm(join(wtDir, 'gone.txt'))
  }
  const t0 = await snapshotTree(wtDir)
  await write(join(wtDir, 'README.md'), reverted ? 'readme\n' : 'changed\n')
  if (!reverted) {
    await write(join(wtDir, 'new [1].txt'), 'new\n')
    await rm(join(wtDir, 'old.txt'))
  }
  await work?.(wtDir)
  const snapshot = await snapshotTree(wtDir)
  const diff = join(built.runDir, 'diff-01.patch')
  await writeReviewBundle({ workTree: wtDir, from: t0, to: snapshot, out: diff })
  const final: FinalData = {
    step: 'approved',
    spec: { path: diff, sha256: snapshot },
    round: 2,
    base: { inputs: 'нет', reports: 'нет' },
    db: { files: [], remarks: [], criteria: [], deferred: [] },
    reviewers: [
      reviewer('worker', 'fake/worker:medium'), reviewer('lead', 'fake/lead:high')
    ],
    architect: architectState(),
    cycle: cycleState(diff),
    academy: 'done',
    versions: [{ diff, snapshot, executorRuns: 1, fixerRuns: 0 }],
    queued: []
  }
  const files = (n: string): { n: string, reportPath: string, logsDir: string } => ({
    n,
    reportPath: join(built.runDir, `report-executor-${n}.md`),
    logsDir: join(built.runDir, `logs-executor-${n}`)
  })
  const model = 'fake/worker:medium'
  const data: ExecutionData = {
    step,
    spec: { ...built.spec, version: '01' },
    t0,
    last: snapshot,
    manifest: '',
    model: 0,
    executorRuns: committing ? 1 : 2,
    diffs: 1,
    run: {
      ...files('01'),
      model,
      snapshot,
      diff,
      ...(committing ? { fullCheck: '/nowhere/01-full-check.log' } : {})
    },
    final,
    approved: { snapshot, diff },
    finish: {
      asks: committing ? 1 : 0,
      refused: 0,
      failures: 0,
      ...(committing ? {} : { check: { ...files('02'), model } })
    }
  }
  built.state.stage = { id: 'execution', data }
  const controller = built.controller({ execution: executionStage })
  controller.start()
  return { built, controller, wtDir, head, snapshot }
}
function data (run: Run): ExecutionData {
  return run.controller.snapshot.stage?.data as ExecutionData
}
async function ledger (run: Run): Promise<string> {
  return await readFile(join(run.built.runDir, 'ledger.md'), 'utf8')
}
async function reply (
  run: Run, key: string, value: unknown, extra: Partial<Completion> = {}
): Promise<void> {
  const runId = run.built.state.agents[key]?.pending?.runId
  assert.ok(runId !== undefined, `${key} has a request out`)
  run.built.subagents.complete(runId, json(value), extra)
  await settle(run.controller)
}
async function message (run: Run, text = 'add new files'): Promise<void> {
  await reply(run, MODERATOR, { message: text })
}
async function resume (run: Run): Promise<void> {
  await run.controller.resume()
  await settle(run.controller)
}
async function amend (run: Run, action: object): Promise<void> {
  await run.controller.amend('task', 'поправка')
  await settle(run.controller)
  await reply(run, ARCHITECT, action)
}
async function fixOrder (run: Run): Promise<object> {
  const path = join(run.built.runDir, 'fix-spec-01.md')
  await write(path, '# Спека исправлений\n')
  return { action: 'fix', fix_spec_path: path }
}
// The run of the full check writes its report and log and answers.
async function checked (run: Run, rc: number, status = 'DONE'): Promise<void> {
  const check = data(run).finish?.check
  assert.ok(check !== undefined)
  await write(check.reportPath, '# Отчёт\n')
  await write(join(check.logsDir, '01-full-check.log'),
    `host /wt check\ntree=${run.snapshot}\nrc=${String(rc)}\n`)
  await reply(run, EXECUTOR,
    { status, summary: 'проверено', report_path: check.reportPath })
}
function lastText (run: Run): string {
  return run.built.subagents.calls.at(-1)?.text ?? ''
}
function commits (run: Run): string {
  return git(run.wtDir, 'rev-list', '--count', 'HEAD')
}
// The run is done with one commit of the approved tree.
function assertDone (run: Run): void {
  assert.equal(run.controller.snapshot.phase, 'done')
  assert.equal(run.controller.snapshot.committed, true)
  assert.equal(commits(run), '2')
  assert.equal(git(run.wtDir, 'rev-parse', 'HEAD^{tree}'), run.snapshot)
  const sha = git(run.wtDir, 'rev-parse', 'HEAD')
  assert.deepEqual(run.controller.snapshot.results.execution,
    { wtDir: run.wtDir, branch: 'master-task', commit: sha })
}
void test('the message makes one commit, the outcome lists the decisions', async () => {
  const run = await start()
  const { worktree } = run.built.state
  assert.ok(worktree !== undefined)
  worktree.dirty = 3
  const path = join(run.built.runDir, 'autonomous-decisions.md')
  await write(path, '# Решения\n\n<!-- note -->\n\n- A1. Первое\n  с продолжением.\n' +
    `- A2. ${'я'.repeat(300)}\n`)
  await message(run)
  assertDone(run)
  assert.equal(git(run.wtDir, 'log', '-1', '--format=%B'), 'add new files')
  assert.equal(git(run.wtDir, 'status', '--short'), '')
  const text = await ledger(run)
  const sha = git(run.wtDir, 'rev-parse', 'HEAD')
  const result = `итог прогона: WT_DIR ${run.wtDir}, ветка master-task, коммит ${sha}`
  for (const line of [result, `решено без тебя: записей 3, ${path}`,
    'решено без тебя: Решения\n', 'решено без тебя: A1. Первое с продолжением.\n',
    `A2. ${'я'.repeat(195)}…\n`,
    'основной рабочей копии (3) в прогон не попали']) {
    assert.ok(text.includes(line), line)
  }
  assert.ok(run.built.ui.notices.some((notice) =>
    notice.includes(result) && notice.includes('A1. Первое')))
  await assert.rejects(run.controller.amend('task', 'поздно'), /закоммичен/)
  run.controller.close()
})
void test('work that leaves nothing to commit ends the run without one', async () => {
  const run = await start('full-check', 'reverted')
  await checked(run, 0)
  assert.equal(run.controller.snapshot.phase, 'done')
  assert.equal(commits(run), '1')
  const text = await ledger(run)
  assert.ok(text.includes('коммита нет: изменений нет'))
  assert.ok(text.includes('не закоммичены: left.txt\n'))
  run.controller.close()
})
void test('a commit made before a crash is taken, not repeated', async () => {
  const run = await start()
  await commitProject(run.wtDir, 'add new files',
    ['README.md', 'new [1].txt', 'old.txt'])
  await message(run)
  assertDone(run)
  assert.ok((await ledger(run)).includes('коммит прогона уже сделан'))
  run.controller.close()
})
const TRAILER = 'Co-Authored-By: a model <model@example.com>'
for (const by of ['the moderator', 'the human']) {
  void test(`a commit with a trailer made while ${by} is asked is not taken`,
    async () => {
      const run = await start()
      if (by === 'the human') {
        for (let turn = 0; turn < 4; turn++) await message(run, '')
      }
      git(run.wtDir, 'add', '-A')
      git(run.wtDir, 'commit', '-q', '-m', 'add new files', '-m', TRAILER)
      const sha = git(run.wtDir, 'rev-parse', 'HEAD')
      if (by === 'the human') {
        run.built.ui.script.push('add new files')
        await run.controller.showPrompts()
        await settle(run.controller)
      } else {
        await message(run)
      }
      await assertTrailerRefused(run, sha)
      git(run.wtDir, 'commit', '-q', '--amend', '-m', 'add new files')
      await resume(run)
      assertDone(run)
      run.controller.close()
    })
}
void test('a good commit made while the human is asked is taken', async () => {
  const run = await start()
  for (let turn = 0; turn < 4; turn++) await message(run, '')
  git(run.wtDir, 'add', '-A')
  git(run.wtDir, 'commit', '-q', '-m', 'add by hand')
  run.built.ui.script.push('add new files')
  await run.controller.showPrompts()
  await settle(run.controller)
  assertDone(run)
  run.controller.close()
})
async function addHook (run: Run, name: string, body: string): Promise<void> {
  const hook = join(run.wtDir, '.git', 'hooks', name)
  await write(hook, `#!/bin/sh\n${body}`)
  await chmod(hook, 0o755)
}
const APPEND_TRAILER = `echo >> "$1"\necho '${TRAILER}' >> "$1"\n`
// The run waits over the trailer of the commit found, and continue does not take it.
async function assertTrailerRefused (run: Run, sha: string): Promise<void> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const reason = run.controller.snapshot.paused?.reason ?? ''
    assert.ok(reason.includes(sha) && reason.includes('трейлер'), reason)
    assert.equal(run.controller.snapshot.committed, false)
    assert.equal(commits(run), '2')
    if (attempt === 0) await resume(run)
  }
}
void test('a commit a hook gave a trailer is not taken when found after a failure',
  async () => {
    const run = await start()
    await addHook(run, 'commit-msg', APPEND_TRAILER)
    // The step fails right after the commit, as on a crash.
    await addHook(run, 'post-commit', 'git checkout -q --detach\n')
    await message(run)
    assert.notEqual(run.controller.snapshot.paused, undefined)
    assert.equal(run.controller.snapshot.committed, false)
    git(run.wtDir, 'checkout', '-q', 'master-task')
    await resume(run)
    await assertTrailerRefused(run, git(run.wtDir, 'rev-parse', 'HEAD'))
    git(run.wtDir, '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '--amend', '-m',
      'add new files')
    await resume(run)
    assertDone(run)
    run.controller.close()
  })
void test('a trailer of a hook stays in a commit made without a failure', async () => {
  const run = await start()
  await addHook(run, 'commit-msg', APPEND_TRAILER)
  await message(run)
  assertDone(run)
  assert.ok(git(run.wtDir, 'log', '-1', '--format=%B').includes(TRAILER))
  run.controller.close()
})
void test('a refusal of a hook pauses the run and continue commits again', async () => {
  const run = await start()
  await refusingHook(run)
  await message(run)
  assert.ok(run.controller.snapshot.paused?.reason.includes('refused by the hook'))
  assert.equal(run.controller.snapshot.committed, false)
  assert.equal(commits(run), '1')
  await rm(join(run.wtDir, '.git', 'hooks', 'pre-commit'))
  await resume(run)
  assertDone(run)
  run.controller.close()
})
async function refusingHook (run: Run): Promise<void> {
  await addHook(run, 'pre-commit', 'echo refused by the hook >&2\nexit 1\n')
}
// The hook refuses the commit of the regulation, then the files are committed by hand.
async function commitByHand (run: Run, ...messages: string[]): Promise<string> {
  await refusingHook(run)
  await message(run)
  assert.ok(run.controller.snapshot.paused?.reason.includes('refused by the hook'))
  git(run.wtDir, 'add', '-A')
  git(run.wtDir, 'commit', '-q', '--no-verify',
    ...messages.flatMap((text) => ['-m', text]))
  await resume(run)
  return git(run.wtDir, 'rev-parse', 'HEAD')
}
void test('a commit with a trailer made after a refusal of a hook is not taken',
  async () => {
    const run = await start()
    const sha = await commitByHand(run, 'add new files', TRAILER)
    await assertTrailerRefused(run, sha)
    git(run.wtDir, 'commit', '-q', '--no-verify', '--amend', '-m', 'add new files')
    await resume(run)
    assertDone(run)
    run.controller.close()
  })
void test('a good commit made after a refusal of a hook is taken', async () => {
  const run = await start()
  await commitByHand(run, 'add by hand')
  assertDone(run)
  run.controller.close()
})
// HEAD moves while git refuses the commit of the regulation, to one with its message.
void test('a commit with a trailer made as git refuses the commit is not taken',
  async () => {
    const run = await start()
    await addHook(run, 'pre-commit',
      `git commit -q --no-verify -m 'add new files' -m '${TRAILER}'\nexit 1\n`)
    await message(run)
    assert.notEqual(run.controller.snapshot.paused, undefined)
    const sha = git(run.wtDir, 'rev-parse', 'HEAD')
    await resume(run)
    await assertTrailerRefused(run, sha)
    run.controller.close()
  })
void test('a commit a hook changed pauses the run until the human mends it', async () => {
  const run = await start()
  const hook = join(run.wtDir, '.git', 'hooks', 'pre-commit')
  await write(hook, '#!/bin/sh\necho hook > hook.txt\ngit add hook.txt\n')
  await chmod(hook, 0o755)
  await message(run)
  const reason = run.controller.snapshot.paused?.reason ?? ''
  assert.ok(reason.includes('расходится') && reason.includes('hook.txt'), reason)
  assert.equal(run.controller.snapshot.committed, false)
  await resume(run)
  assert.notEqual(run.controller.snapshot.paused, undefined)
  assert.equal(commits(run), '2')
  await rm(hook)
  await rm(join(run.wtDir, 'hook.txt'))
  git(run.wtDir, 'add', '-A')
  git(run.wtDir, 'commit', '-q', '--amend', '-m', 'mended by the human')
  await resume(run)
  assertDone(run)
  run.controller.close()
})
const DIFF_FILES = 'README.md\nnew [1].txt\nold.txt'
function committed (run: Run): string {
  return git(run.wtDir, 'diff', '--name-only', '--no-renames', run.head, 'HEAD')
}
// The run is done with one commit of the approved diff, the files left out named.
async function assertDoneWithout (run: Run): Promise<void> {
  assert.equal(run.controller.snapshot.phase, 'done')
  assert.equal(run.controller.snapshot.committed, true)
  assert.equal(commits(run), '2')
  assert.equal(committed(run), DIFF_FILES)
  const left = 'не закоммичены: gone.txt, kept.txt, left.txt\n'
  assert.ok((await ledger(run)).includes(left))
}
// The run waits for the human over the file, without a second commit.
async function assertRefused (run: Run, file: string): Promise<void> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const reason = run.controller.snapshot.paused?.reason ?? ''
    assert.ok(reason.includes('расходится') && reason.includes(file), reason)
    assert.equal(run.controller.snapshot.committed, false)
    assert.equal(git(run.wtDir, 'rev-list', '--count', `${run.head}..HEAD`), '1')
    if (attempt === 0) await resume(run)
  }
}
void test('files changed before T0 and left alone stay out of the commit', async () => {
  const run = await start('committing', 'left')
  await message(run)
  await assertDoneWithout(run)
  run.controller.close()
})
for (const file of ['gone.txt', 'kept.txt', 'left.txt']) {
  const changes = [['its content', '']]
  // The content of a deleted file is its deletion.
  if (file !== 'gone.txt') changes.push(['another content', `echo hook > ${file}\n`])
  for (const [content, change] of changes) {
    const name = `a hook adding ${file} with ${content} pauses the run`
    void test(name, async () => {
      const run = await start('committing', 'left')
      const hook = join(run.wtDir, '.git', 'hooks', 'pre-commit')
      await write(hook, `#!/bin/sh\n${change}git add ${file}\n`)
      await chmod(hook, 0o755)
      await message(run)
      await assertRefused(run, file)
      await rm(hook)
      git(run.wtDir, 'reset', '-q', 'HEAD^', '--', file)
      git(run.wtDir, 'commit', '-q', '--amend', '--no-edit')
      await resume(run)
      await assertDoneWithout(run)
      run.controller.close()
    })
  }
}
void test('a commit with a file changed before T0 is not taken after a crash',
  async () => {
    const run = await start('committing', 'left')
    await commitProject(run.wtDir, 'add new files',
      ['README.md', 'new [1].txt', 'old.txt', 'left.txt'])
    await message(run)
    await assertRefused(run, 'left.txt')
    run.controller.close()
  })
// The human puts the commit right and continues the run, which ends with one commit of
// the approved tree.
async function mend (run: Run): Promise<void> {
  git(run.wtDir, 'commit', '-q', '--amend', '--no-edit')
  await resume(run)
  assert.equal(run.controller.snapshot.phase, 'done')
  assert.equal(run.controller.snapshot.committed, true)
  assert.equal(git(run.wtDir, 'rev-list', '--count', `${run.head}..HEAD`), '1')
  assert.equal(git(run.wtDir, 'rev-parse', 'HEAD^{tree}'), run.snapshot)
}
for (const file of ['README.md', 'new [1].txt', 'old.txt']) {
  void test(`a hook changing the approved ${file} pauses the run`, async () => {
    const run = await start()
    const hook = join(run.wtDir, '.git', 'hooks', 'pre-commit')
    await write(hook, `#!/bin/sh\necho hook > '${file}'\ngit add '${file}'\n`)
    await chmod(hook, 0o755)
    await message(run)
    await assertRefused(run, file)
    await rm(hook)
    if (file === 'old.txt') await rm(join(run.wtDir, file))
    else git(run.wtDir, 'checkout', '-q', run.snapshot, '--', file)
    git(run.wtDir, 'add', '-A')
    await mend(run)
    run.controller.close()
  })
  void test(`a commit without the approved ${file} is not taken`, async () => {
    const run = await start()
    const paths = DIFF_FILES.split('\n').filter((name) => name !== file)
    await commitProject(run.wtDir, 'add new files', paths)
    await message(run)
    await assertRefused(run, file)
    git(run.wtDir, 'add', '-A')
    await mend(run)
    run.controller.close()
  })
}
// A submodule with ignore=all, set in .gitmodules or in the config of the repository.
async function addSubmodule (
  wtDir: string, where: 'gitmodules' | 'config'
): Promise<void> {
  const sub = join(wtDir, 'sub')
  await initRepo(sub, { 'inside.txt': 'one\n' })
  const ignore = where === 'gitmodules' ? '\tignore = all\n' : ''
  await write(join(wtDir, '.gitmodules'),
    `[submodule "sub"]\n\tpath = sub\n\turl = ./sub\n${ignore}`)
  git(wtDir, 'add', '.gitmodules', 'sub')
  git(wtDir, 'commit', '-q', '-m', 'add a submodule')
  if (where === 'config') git(wtDir, 'config', 'submodule.sub.ignore', 'all')
}
async function moveSubmodule (wtDir: string): Promise<void> {
  const sub = join(wtDir, 'sub')
  await write(join(sub, 'inside.txt'), 'two\n')
  git(sub, 'commit', '-q', '-a', '-m', 'move')
}
function gitlink (wtDir: string, rev: string): string {
  return git(wtDir, 'rev-parse', `${rev}:sub`)
}
for (const where of ['gitmodules', 'config'] as const) {
  const prepare = async (wtDir: string): Promise<void> => {
    await addSubmodule(wtDir, where)
  }
  void test(`a submodule moved outside the diff pauses the run, ignore in ${where}`,
    async () => {
      const run = await start('committing', undefined, prepare)
      await moveSubmodule(run.wtDir)
      const moved = git(join(run.wtDir, 'sub'), 'rev-parse', 'HEAD')
      git(run.wtDir, 'add', '-A', '--', 'README.md', 'new [1].txt', 'old.txt')
      git(run.wtDir, 'update-index', '--cacheinfo', `160000,${moved},sub`)
      git(run.wtDir, 'commit', '-q', '-m', 'add new files')
      assert.equal(gitlink(run.wtDir, 'HEAD'), moved)
      await message(run)
      const reason = run.controller.snapshot.paused?.reason ?? ''
      assert.ok(reason.includes('расходится') && reason.includes(': sub;'), reason)
      assert.equal(run.controller.snapshot.committed, false)
      assert.equal(git(run.wtDir, 'rev-list', '--count', `${run.head}..HEAD`), '1')
      run.controller.close()
    })
  void test(`an approved submodule move is committed, ignore in ${where}`, async () => {
    const run = await start('committing', undefined, prepare, moveSubmodule)
    const moved = git(join(run.wtDir, 'sub'), 'rev-parse', 'HEAD')
    assert.equal(gitlink(run.wtDir, run.snapshot), moved)
    await message(run)
    assert.equal(run.controller.snapshot.paused, undefined)
    assert.equal(run.controller.snapshot.phase, 'done')
    assert.equal(run.controller.snapshot.committed, true)
    assert.equal(git(run.wtDir, 'rev-list', '--count', `${run.head}..HEAD`), '1')
    assert.equal(gitlink(run.wtDir, 'HEAD'), moved)
    assert.equal(git(run.wtDir, 'rev-parse', 'HEAD^{tree}'), run.snapshot)
    run.controller.close()
  })
}
function stageGitlink (wtDir: string, sha: string): void {
  git(wtDir, 'update-index', '--cacheinfo', `160000,${sha},sub`)
}
const inGitmodules = async (wtDir: string): Promise<void> => {
  await addSubmodule(wtDir, 'gitmodules')
}
for (const kept of ['the old', 'a third']) {
  void test(`an approved submodule left at ${kept} commit pauses the run`, async () => {
    const run = await start('committing', undefined, inGitmodules, moveSubmodule)
    const sub = join(run.wtDir, 'sub')
    const moved = git(sub, 'rev-parse', 'HEAD')
    git(run.wtDir, 'add', '-A', '--', ...DIFF_FILES.split('\n'))
    if (kept === 'a third') {
      const tree = `${moved}^{tree}`
      stageGitlink(run.wtDir,
        git(sub, 'commit-tree', '-p', moved, '-m', 'third', tree))
    }
    git(run.wtDir, 'commit', '-q', '-m', 'add new files')
    assert.notEqual(gitlink(run.wtDir, 'HEAD'), moved)
    await message(run)
    await assertRefused(run, ': sub;')
    stageGitlink(run.wtDir, moved)
    await mend(run)
    run.controller.close()
  })
}
void test('a submodule outside the diff pauses the run until it is taken out',
  async () => {
    const run = await start('committing', undefined, inGitmodules)
    const old = gitlink(run.wtDir, 'HEAD')
    await moveSubmodule(run.wtDir)
    const sub = join(run.wtDir, 'sub')
    const extra = join(run.wtDir, 'extra.txt')
    await write(extra, 'extra\n')
    git(run.wtDir, 'add', '-A', '--', ...DIFF_FILES.split('\n'), 'extra.txt')
    stageGitlink(run.wtDir, git(sub, 'rev-parse', 'HEAD'))
    git(run.wtDir, 'commit', '-q', '-m', 'add new files')
    await message(run)
    await assertRefused(run, ': extra.txt, sub;')
    git(run.wtDir, 'rm', '-q', '-f', 'extra.txt')
    git(run.wtDir, 'commit', '-q', '--amend', '--no-edit')
    await resume(run)
    await assertRefused(run, ': sub;')
    git(sub, 'reset', '-q', '--hard', old)
    stageGitlink(run.wtDir, old)
    await mend(run)
    run.controller.close()
  })
void test('a tree changed before the commit takes a full round instead', async () => {
  const run = await start()
  await write(join(run.wtDir, 'late.txt'), 'late\n')
  await message(run)
  assert.equal(git(run.wtDir, 'rev-parse', 'HEAD'), run.head)
  assert.equal(data(run).step, 'final')
  assert.equal(data(run).final?.step, 'review')
  assert.equal(data(run).final?.round, 3)
  assert.equal(data(run).approved, undefined)
  assert.equal(data(run).run.fullCheck, undefined)
  assert.equal(data(run).run.diff, join(run.built.runDir, 'diff-02.patch'))
  run.controller.close()
})
void test('a full check changing the tree takes a full round instead', async () => {
  const run = await start('full-check')
  await write(join(run.wtDir, 'made.txt'), 'made by the check\n')
  await checked(run, 0)
  assert.equal(data(run).final?.step, 'review')
  assert.equal(data(run).final?.round, 3)
  assert.equal(data(run).run.fullCheck, undefined)
  run.controller.close()
})
void test('a failed check goes to the architect, the third to the human', async () => {
  const run = await start('full-check')
  for (const n of ['03', '04']) {
    await checked(run, 1)
    assert.equal(data(run).final?.step, 'architect')
    assert.ok(lastText(run).includes('Полная проверка перед коммитом не пройдена'))
    await reply(run, ARCHITECT, { decisions: [], next: { action: 'none' } })
    assert.equal(data(run).step, 'full-check')
    assert.equal(data(run).finish?.check?.n, n)
  }
  await checked(run, 1)
  assert.equal(data(run).step, 'check-refused')
  run.built.ui.script.push('Повторить полную проверку')
  await run.controller.showPrompts()
  await settle(run.controller)
  assert.equal(data(run).step, 'full-check')
  await checked(run, 0)
  assert.equal(data(run).step, 'committing')
  await message(run)
  assertDone(run)
  run.controller.close()
})
void test('an amendment fix waits for the check and replaces the commit', async () => {
  const run = await start('full-check')
  await amend(run, await fixOrder(run))
  assert.equal(data(run).step, 'full-check')
  assert.equal(data(run).final?.queued.length, 1)
  await checked(run, 0)
  assert.equal(data(run).step, 'executor')
  assert.equal(data(run).run.executor, true)
  assert.equal(commits(run), '1')
  run.controller.close()
})
void test('stop ends the full check, and none starts a new one', async () => {
  const run = await start('full-check')
  await amend(run, { action: 'stop', reason: 'стоп' })
  await reply(run, EXECUTOR, '', { success: false, interrupted: true })
  assert.equal(data(run).step, 'final')
  await amend(run, NONE)
  assert.equal(data(run).step, 'full-check')
  assert.equal(data(run).finish?.check?.n, '03')
  assert.equal(run.controller.snapshot.paused, undefined)
  await checked(run, 0)
  assert.equal(data(run).step, 'committing')
  run.controller.close()
})
void test('an amendment in the queue holds the commit until its answer', async () => {
  const run = await start()
  await run.controller.amend('task', 'поправка')
  await settle(run.controller)
  await message(run)
  assert.equal(commits(run), '1')
  assert.equal(data(run).step, 'final')
  await reply(run, ARCHITECT, NONE)
  assert.equal(data(run).step, 'committing')
  await message(run)
  assertDone(run)
  run.controller.close()
})
void test('a message after an amendment fix is dropped', async () => {
  const run = await start()
  await amend(run, await fixOrder(run))
  assert.equal(data(run).step, 'executor')
  await message(run)
  assert.equal(commits(run), '1')
  assert.equal(data(run).step, 'executor')
  run.controller.close()
})
void test('a bad message goes back three times, then the human gives one', async () => {
  const run = await start()
  for (const bad of ['', 'add\nfiles', 'add files\r', 'add. Co-Authored-By: a model']) {
    assert.equal(run.controller.snapshot.prompts.length, 0)
    await message(run, bad)
  }
  assert.equal(commits(run), '1')
  assert.equal(run.controller.snapshot.prompts.length, 1)
  run.built.ui.script.push('add files by hand')
  await run.controller.showPrompts()
  await settle(run.controller)
  assertDone(run)
  assert.equal(git(run.wtDir, 'log', '-1', '--format=%B'), 'add files by hand')
  run.controller.close()
})
const INTERRUPTED = { success: false, interrupted: true }
// The spec of fixes is in the message of a new request to the executor; an earlier
// request to the architect names its path too.
function assertFixRuns (run: Run): void {
  assert.equal(run.controller.snapshot.paused, undefined)
  assert.equal(data(run).step, 'executor')
  const pending = run.controller.snapshot.agents[EXECUTOR]?.pending
  assert.equal(pending?.purpose, 'execution:executor')
  const sent = run.built.subagents.calls.find((call) => call.runId === pending.runId)
  assert.ok(sent?.text.includes(join(run.built.runDir, 'fix-spec-01.md')))
}
void test('a fix after stop reaches the executor before its turn has ended', async () => {
  const run = await start('full-check')
  await amend(run, { action: 'stop', reason: 'стоп' })
  await amend(run, await fixOrder(run))
  assert.equal(run.controller.snapshot.paused, undefined)
  await reply(run, EXECUTOR, '', INTERRUPTED)
  assertFixRuns(run)
  run.controller.close()
})
void test('a fix after stop reaches the executor after its turn has ended', async () => {
  const run = await start('full-check')
  await amend(run, { action: 'stop', reason: 'стоп' })
  await reply(run, EXECUTOR, '', INTERRUPTED)
  await amend(run, await fixOrder(run))
  assertFixRuns(run)
  run.controller.close()
})
async function restart (run: Run): Promise<void> {
  run.controller.close()
  const loaded = await loadState(run.built.runDir)
  run.built.state = loaded
  run.controller = run.built.controller({ execution: executionStage }, {}, loaded)
  run.controller.start()
  await run.controller.reconcile()
  await settle(run.controller)
}
void test('a fix after stop reaches the executor across a restart', async () => {
  const run = await start('full-check')
  await amend(run, { action: 'stop', reason: 'стоп' })
  await amend(run, await fixOrder(run))
  run.built.subagents.setStatus('session running')
  await restart(run)
  await reply(run, EXECUTOR, '', INTERRUPTED)
  assertFixRuns(run)
  run.controller.close()
})
for (const status of ['session idle', 'last turn aborted']) {
  void test(`a fix reaches the executor whose turn ended unseen: ${status}`, async () => {
    const run = await start('full-check')
    await amend(run, { action: 'stop', reason: 'стоп' })
    await amend(run, await fixOrder(run))
    run.built.subagents.setStatus(status)
    await restart(run)
    assertFixRuns(run)
    run.controller.close()
  })
}
// A failed check the form would take: the third in a row or the fourth refused report.
async function lastFailure (
  run: Run, kind: 'third check' | 'fourth report', before: () => Promise<void>
): Promise<void> {
  if (kind === 'third check') {
    const finished = data(run).finish
    assert.ok(finished !== undefined)
    finished.failures = 2
    await before()
    await checked(run, 1)
    return
  }
  const refused = async (): Promise<void> => {
    await reply(run, EXECUTOR,
      { status: 'DONE', summary: 'x', report_path: '/nowhere/report.md' })
  }
  for (let turn = 0; turn < 3; turn++) await refused()
  await before()
  await refused()
}
for (const kind of ['third check', 'fourth report'] as const) {
  void test(`a queued fix takes a ${kind} without a form`, async () => {
    const run = await start('full-check')
    await lastFailure(run, kind, async () => { await amend(run, await fixOrder(run)) })
    assertFixRuns(run)
    assert.deepEqual(run.controller.snapshot.prompts, [])
    run.controller.close()
  })
  void test(`a waiting event takes a ${kind} to the architect`, async () => {
    const run = await start('full-check')
    await lastFailure(run, kind, async () => {
      const spec = run.built.spec
      await amend(run,
        { action: 'spec', spec_path: spec?.path, sha256: spec?.sha256 })
    })
    assert.equal(data(run).step, 'final')
    assert.equal(data(run).final?.step, 'architect')
    assert.deepEqual(run.controller.snapshot.prompts, [])
    assert.ok(lastText(run).includes('неприменима'))
    assert.ok(lastText(run).includes('Полная проверка перед коммитом не пройдена'))
    run.controller.close()
  })
}
// HEAD off the branch of the run at a step: the run waits until the human is back on it.
async function assertOffBranch (run: Run, now: string): Promise<void> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const reason = run.controller.snapshot.paused?.reason ?? ''
    assert.ok(reason.includes(`${now} вместо ветки master-task`), reason)
    assert.equal(run.controller.snapshot.committed, false)
    if (attempt === 0) await resume(run)
  }
}
const OFF = [
  { args: ['--detach'], now: 'отсоединён' },
  { args: ['-b', 'other'], now: 'refs/heads/other' }
]
for (const { args, now } of OFF) {
  void test(`HEAD ${now} before the commit pauses the run`, async () => {
    const run = await start()
    git(run.wtDir, 'checkout', '-q', ...args)
    await message(run)
    await assertOffBranch(run, now)
    assert.equal(commits(run), '1')
    git(run.wtDir, 'checkout', '-q', 'master-task')
    await resume(run)
    assertDone(run)
    run.controller.close()
  })
  void test(`HEAD ${now} after the full check pauses the run`, async () => {
    const run = await start('full-check')
    git(run.wtDir, 'checkout', '-q', ...args)
    await checked(run, 0)
    await assertOffBranch(run, now)
    git(run.wtDir, 'checkout', '-q', 'master-task')
    await resume(run)
    assert.equal(data(run).step, 'committing')
    run.controller.close()
  })
  void test(`a commit found with HEAD ${now} is not taken`, async () => {
    const run = await start()
    git(run.wtDir, 'checkout', '-q', ...args)
    await commitProject(run.wtDir, 'add new files', DIFF_FILES.split('\n'))
    await message(run)
    await assertOffBranch(run, now)
    git(run.wtDir, 'branch', '-f', 'master-task', 'HEAD')
    git(run.wtDir, 'checkout', '-q', 'master-task')
    await resume(run)
    assertDone(run)
    run.controller.close()
  })
}
const RESERVE = 'executor/fake/lead:high'
async function failTurns (run: Run): Promise<void> {
  for (let turn = 0; turn < 3; turn++) {
    await reply(run, EXECUTOR, 'failed', { success: false })
  }
}
function onlyModel (run: Run): void {
  run.controller.snapshot.setup?.models.executor.splice(1)
}
for (const { args, now } of OFF) {
  for (const [tree, reserve] of [
    ['approved', true], ['changed', true], ['approved', false], ['changed', false]
  ] as const) {
    const name = `a failed check with HEAD ${now}, a tree ${tree} and ` +
      `${reserve ? 'a' : 'no'} reserve waits for the branch`
    void test(name, async () => {
      const run = await start('full-check')
      if (!reserve) onlyModel(run)
      if (tree === 'changed') await write(join(run.wtDir, 'made.txt'), 'made\n')
      git(run.wtDir, 'checkout', '-q', ...args)
      await failTurns(run)
      const calls = run.built.subagents.calls.length
      await assertOffBranch(run, now)
      assert.equal(run.built.subagents.calls.length, calls)
      assert.equal(data(run).model, 0)
      assert.equal(data(run).executorRuns, 2)
      assert.equal(run.controller.snapshot.agents[RESERVE]?.pending, undefined)
      git(run.wtDir, 'checkout', '-q', 'master-task')
      await resume(run)
      assert.deepEqual(run.controller.snapshot.prompts, [])
      // No model to take over and no new tree: the pause of any failed only model.
      if (tree === 'approved' && !reserve) {
        assert.equal(run.controller.snapshot.paused?.reason, `${EXECUTOR}: complete`)
        assert.equal(data(run).executorRuns, 2)
        const launches = run.built.subagents.calls.length
        // The request of the fixture has no assignment file, which a retry reads.
        const path = run.controller.snapshot.agents[EXECUTOR].pending?.assignmentPath
        await write(path ?? '', 'задание')
        await resume(run)
        assert.equal(run.controller.snapshot.paused, undefined)
        assert.equal(data(run).model, 0)
        assert.equal(data(run).step, 'full-check')
        assert.equal(run.built.subagents.calls.length, launches + 1)
        assert.ok(run.controller.snapshot.agents[EXECUTOR].pending?.purpose
          .startsWith('execution:full-check:'))
        run.controller.close()
        return
      }
      assert.equal(run.controller.snapshot.paused, undefined)
      assert.equal(data(run).model, reserve ? 1 : 0)
      assert.equal((await ledger(run)).includes('заменяет'),
        reserve && tree === 'approved')
      if (tree === 'changed') {
        assert.equal(data(run).final?.step, 'review')
      } else {
        const key = reserve ? RESERVE : EXECUTOR
        assert.equal(data(run).step, 'full-check')
        assert.equal(data(run).finish?.check?.n, '03')
        assert.equal(data(run).executorRuns, 3)
        assert.equal(run.controller.snapshot.agents[key]?.pending?.purpose,
          'execution:full-check:03')
      }
      run.controller.close()
    })
  }
  void test(`a report refused with HEAD ${now} goes back on the branch`, async () => {
    const run = await start('full-check')
    git(run.wtDir, 'checkout', '-q', ...args)
    const calls = run.built.subagents.calls.length
    await reply(run, EXECUTOR,
      { status: 'DONE', summary: 'x', report_path: '/nowhere/report.md' })
    await assertOffBranch(run, now)
    assert.equal(run.built.subagents.calls.length, calls)
    git(run.wtDir, 'checkout', '-q', 'master-task')
    await resume(run)
    assert.equal(run.controller.snapshot.paused, undefined)
    assert.equal(data(run).step, 'full-check')
    assert.ok(lastText(run).includes('Регламент вернул ответ'))
    assert.equal(data(run).finish?.check?.returns, 1)
    run.controller.close()
  })
}
void test('the form an older version left after a failed check goes on', async () => {
  const run = await start('full-check')
  const finish = data(run).finish
  assert.ok(finish?.check !== undefined)
  finish.lost = 'исполнитель отказал'
  run.built.state.agents[EXECUTOR].pending = undefined
  run.built.state.prompts.push({
    id: 'p90',
    title: 'Полная проверка ждёт ветку',
    target: {
      kind: 'stage', stage: 'execution', tag: `finish:branch:${finish.check.n}`
    }
  })
  await run.controller.showPrompts()
  await settle(run.controller)
  assert.deepEqual(run.controller.snapshot.prompts, [])
  assert.equal(data(run).finish?.lost, undefined)
  assert.equal(run.controller.snapshot.agents[RESERVE]?.pending?.purpose,
    'execution:full-check:03')
  run.controller.close()
})
void test('a failed check of the only model pauses and repeats on the branch',
  async () => {
    const run = await start('full-check')
    // A request of the stage itself has the assignment file the repeat of the core reads.
    await checked(run, 1)
    await reply(run, ARCHITECT, { decisions: [], next: { action: 'none' } })
    onlyModel(run)
    await failTurns(run)
    assert.equal(run.controller.snapshot.paused?.reason, `${EXECUTOR}: complete`)
    assert.deepEqual(run.controller.snapshot.prompts, [])
    await resume(run)
    assert.equal(run.controller.snapshot.paused, undefined)
    assert.equal(data(run).finish?.check?.n, '03')
    assert.equal(run.controller.snapshot.agents[EXECUTOR]?.pending?.purpose,
      'execution:full-check:03')
    run.controller.close()
  })
for (const reserve of [true, false]) {
  const left = reserve ? 'a' : 'no'
  void test(`a tree a failed check changed is a new version with ${left} reserve`,
    async () => {
      const run = await start('full-check')
      if (!reserve) onlyModel(run)
      await write(join(run.wtDir, 'made.txt'), 'made by the check\n')
      for (let turn = 0; turn < 3; turn++) {
        await reply(run, EXECUTOR, 'failed', { success: false })
      }
      assert.equal(run.controller.snapshot.paused, undefined)
      assert.equal(data(run).final?.step, 'review')
      assert.equal(data(run).final?.round, 3)
      assert.equal(data(run).approved, undefined)
      assert.equal(data(run).model, reserve ? 1 : 0)
      assert.equal(run.built.state.agents[RESERVE]?.pending, undefined)
      run.controller.close()
    })
}
async function fixWithoutChanges (run: Run): Promise<void> {
  await reply(run, ARCHITECT, { decisions: [], next: await fixOrder(run) })
  const report = data(run).run.reportPath
  await write(report, '# Отчёт\n')
  await write(join(data(run).run.logsDir, '01-test.log'), 'host /wt test\nok\nrc=0\n')
  await reply(run, EXECUTOR, { status: 'DONE', summary: 'done', report_path: report })
  await reply(run, ARCHITECT, { result: 'accept' })
  // The work of the spec of fixes takes a full round of the reviewers.
  for (const item of data(run).final?.reviewers ?? []) {
    await write(item.plan, '# План\n')
    await write(item.review, 'APPROVED\nПроверено.\n')
    await reply(run, `reviewer/${item.model}`,
      { verdict: 'APPROVED', path: item.review })
  }
}
void test('failed checks count on over a spec of fixes that keeps the tree', async () => {
  const run = await start('full-check')
  await checked(run, 1)
  await fixWithoutChanges(run)
  assert.equal(data(run).step, 'full-check')
  assert.equal(data(run).finish?.failures, 1)
  await checked(run, 1)
  assert.equal(data(run).finish?.failures, 2)
  await reply(run, ARCHITECT, { decisions: [], next: { action: 'none' } })
  await checked(run, 1)
  assert.equal(data(run).step, 'check-refused')
  run.controller.close()
})
void test('failed checks of another tree do not count', async () => {
  const run = await start('full-check')
  const finished = data(run).finish
  assert.ok(finished !== undefined)
  finished.failures = 2
  finished.failedOn = run.head
  await checked(run, 1)
  assert.equal(data(run).finish?.failures, 1)
  assert.equal(data(run).finish?.failedOn, run.snapshot)
  run.controller.close()
})
void test('a file named as a logs directory does not stop the check', async () => {
  const run = await start('full-check')
  const taken = ['00', '03', '05'].map((n) => `logs-executor-${n}`)
  for (const name of [...taken, 'logs-fixer-01']) {
    await write(join(run.built.runDir, name), 'not a directory\n')
  }
  // The first launch after the failed one and the repeat after it.
  for (const n of ['04', '06']) {
    await checked(run, 1)
    await reply(run, ARCHITECT, { decisions: [], next: { action: 'none' } })
    assert.equal(run.controller.snapshot.paused, undefined)
    assert.equal(data(run).finish?.check?.n, n)
    const logs = join(run.built.runDir, `logs-executor-${n}`)
    assert.equal(data(run).finish?.check?.logsDir, logs)
    assert.ok(lastText(run).includes(logs))
    assert.ok((await stat(logs)).isDirectory())
  }
  assert.ok(lastText(run).includes(
    join(run.built.runDir, 'logs-executor-02', '01-full-check.log')))
  for (const name of taken) {
    assert.equal(await readFile(join(run.built.runDir, name), 'utf8'),
      'not a directory\n')
  }
  run.controller.close()
})
for (const status of ['DONE', 'DONE_WITH_CONCERNS', 'BLOCKED']) {
  void test(`a check ${status} without a passed log names what is missing`, async () => {
    const run = await start('full-check')
    await checked(run, 1, status)
    const missing = 'нет лога `<NN>-full-check.log` с ' +
      `\`tree=${run.snapshot}\` и \`rc=0\``
    assert.equal(lastText(run).includes(missing), status !== 'BLOCKED')
    assert.equal((await ledger(run)).includes(missing), status !== 'BLOCKED')
    run.controller.close()
  })
}
const DECISIONS: Array<[string, string, string[]]> = [
  ['paragraphs beside a list',
    'Абзацем первое\nдальше.\n\n- Второе\n  с отступом\n\n  и абзацем\n\nТретье.\n',
    ['Абзацем первое дальше.', 'Второе с отступом и абзацем', 'Третье.']],
  ['numbered headings with a list inside',
    '## A01\n\n- Вопрос: а?\n- Решение: б.\n\n- Основание: в.\n\n## A02\nтекст\n',
    ['A01 - Вопрос: а? - Решение: б. - Основание: в.', 'A02 текст']],
  ['numbers behind any markup',
    'Вступление.\n\n- A01. a\n* **A02.** b\n3) A03 c\n### A04 d\n**A05** e\nA06 f\n' +
      '- __A07__ g\n# A08 h\n',
    ['Вступление.', 'A01. a', '**A02.** b', 'A03 c', 'A04 d', '**A05** e', 'A06 f',
      '__A07__ g', 'A08 h']],
  ['headings over lists',
    'Вступление\n\n## Первое\n\n- a\n- b\n\n### Ещё\n\n## Второе\nc\n',
    ['Вступление', 'Первое', 'a', 'b', 'Ещё', 'Второе c']],
  ['a paragraph and an item beside a long numbered item',
    `Решение абзацем.\n\n- A01. ${'я'.repeat(250)}\n- Пункт без номера.\n`,
    ['Решение абзацем.', `A01. ${'я'.repeat(194)}…`, 'Пункт без номера.']],
  ['numbered items beside a paragraph',
    '- A01. a\n\nАбзацем.\n\n- A02. b\n  - вложенный\n\n  - ещё\n',
    ['A01. a', 'Абзацем.', 'A02. b - вложенный - ещё']],
  ['a heading without a number after a numbered one',
    '## A01\n\n- a\n- b\n\n## Другое\nтекст\n', ['A01 - a - b', 'Другое текст']],
  ['a numbered paragraph over a list',
    'A01. Решение.\n\n- a\n- b\n\nОтдельный абзац.\n',
    ['A01. Решение. - a - b', 'Отдельный абзац.']],
  ['a group of numbered items',
    '## Группа\n\n- A01. a\n- A02. b\n', ['Группа', 'A01. a', 'A02. b']],
  ['a numbered item under a heading without a number',
    '## Первое\nтекст\n\n- A01. Второе\n- Третье\n',
    ['Первое текст', 'A01. Второе', 'Третье']],
  ['a heading after list items',
    '- Первое\n- Второе\n\n## Третье\nтекст\n', ['Первое', 'Второе', 'Третье текст']],
  ['headings inside a heading without a number',
    '## Группа\nо ней\n\n### Первое\na\n\n### Второе\nb\n',
    ['Группа о ней', 'Первое a', 'Второе b']],
  ['a heading inside a numbered one',
    '## A01\n\n### Основание\nтекст\n', ['A01', 'Основание текст']],
  ['a deeper heading with a text between numbered ones',
    '## A01. Первое\nтекст\n\n### Второе решение\nдругой\n\n## A02\nтретий\n',
    ['A01. Первое текст', 'Второе решение другой', 'A02 третий']],
  ['a second title in the middle',
    '- a\n\n# Ещё решения\n\n- b\n- c\n', ['a', 'Ещё решения', 'b', 'c']],
  ['long items under a heading without a number',
    `## Решения\n\n- ${'а'.repeat(120)}\n- ${'б'.repeat(120)}\n- ${'в'.repeat(120)}\n`,
    ['Решения', 'а'.repeat(120), 'б'.repeat(120), 'в'.repeat(120)]],
  ['paragraphs under a heading without a number',
    '## Решения\n\nПервое.\n\nВторое.\n', ['Решения', 'Первое.', 'Второе.']],
  ['fields of a decision without a number',
    '## Первое\n\n- Вопрос: а?\n- Решение: б.\n',
    ['Первое', 'Вопрос: а?', 'Решение: б.']]
]
// Every case of the table stands under the title of the file, a record of its own.
const FILES: Array<[string, string, string[]]> = [
  ...DECISIONS.map(([kind, text, records]): [string, string, string[]] =>
    [kind, `# Решения\n\n${text}`, ['Решения', ...records]]),
  ['a decision in the first heading of the file',
    '# Первое решение\n\n- Второе решение\n', ['Первое решение', 'Второе решение']],
  ['a file of one heading', '# Единственное решение\n', ['Единственное решение']]
]
for (const [kind, text, records] of FILES) {
  void test(`the outcome takes a line for a decision: ${kind}`, async () => {
    const run = await start()
    const path = join(run.built.runDir, 'autonomous-decisions.md')
    await write(path, text)
    await message(run)
    const lines = (await ledger(run)).split('\n')
      .map((line) => line.split('решено без тебя: ')[1])
      .filter((line) => line !== undefined)
    assert.deepEqual(lines, [`записей ${String(records.length)}, ${path}`, ...records])
    run.controller.close()
  })
}
// The git configuration of the user of one test: its own file instead of the host's.
async function withConfig (
  lines: (dir: string) => Promise<string[]>, body: () => Promise<void>
): Promise<void> {
  const dir = await tempDir()
  const path = join(dir, 'gitconfig')
  await write(path, `${(await lines(dir)).join('\n')}\n`)
  await withEnv({ GIT_CONFIG_GLOBAL: path }, body)
}
// A reversible clean and smudge filter for the text files.
async function rot13 (dir: string): Promise<string[]> {
  const attributes = join(dir, 'attributes')
  await write(attributes, '*.md filter=rot\n*.txt filter=rot\n')
  const command = 'tr a-zA-Z n-za-mN-ZA-M'
  return ['[core]', `\tattributesFile = ${attributes}`, '[filter "rot"]',
    `\tclean = ${command}`, `\tsmudge = ${command}`, '\trequired = true']
}
// The run is done with one commit of the approved diff, whatever git stored for it.
async function assertFiltered (run: Run): Promise<void> {
  assert.equal(run.controller.snapshot.paused, undefined)
  assert.equal(run.controller.snapshot.phase, 'done')
  assert.equal(run.controller.snapshot.committed, true)
  assert.equal(commits(run), '2')
  assert.equal(committed(run), DIFF_FILES)
  assert.ok(!(await ledger(run)).includes('не закоммичены'))
}
void test('a file the user ignores is committed', async () => {
  await withConfig(async (dir) => {
    await write(join(dir, 'ignore'), 'new*\n')
    return ['[core]', `\texcludesFile = ${join(dir, 'ignore')}`]
  }, async () => {
    const run = await start()
    await message(run)
    assertDone(run)
    run.controller.close()
  })
})
void test('a clean filter of the user does not differ from the approved', async () => {
  await withConfig(rot13, async () => {
    const run = await start()
    await message(run)
    await assertFiltered(run)
    assert.equal(git(run.wtDir, 'cat-file', 'blob', 'HEAD:README.md'), 'punatrq')
    run.controller.close()
  })
})
for (const [kind, hook] of [
  ['content', 'echo hook > README.md\ngit add README.md\n'],
  ['mode', 'git update-index --chmod=+x README.md\n']
]) {
  void test(`a hook changing the ${kind} of a filtered file pauses the run`, async () => {
    await withConfig(rot13, async () => {
      const run = await start()
      const path = join(run.wtDir, '.git', 'hooks', 'pre-commit')
      await write(path, `#!/bin/sh\n${hook}`)
      await chmod(path, 0o755)
      await message(run)
      await assertRefused(run, ': README.md;')
      run.controller.close()
    })
  })
}
void test('a filtered file taken back to the start stays out of the commit', async () => {
  await withConfig(rot13, async () => {
    const run = await start('full-check', 'reverted')
    await checked(run, 0)
    assert.equal(run.controller.snapshot.paused, undefined)
    assert.equal(run.controller.snapshot.phase, 'done')
    assert.equal(commits(run), '1')
    assert.ok((await ledger(run)).includes('не закоммичены: left.txt\n'))
    run.controller.close()
  })
})
void test('line endings core.autocrlf converts do not differ', async () => {
  await withConfig(async () => ['[core]', '\tautocrlf = true'], async () => {
    const run = await start('committing', undefined, undefined, async (wtDir) => {
      await write(join(wtDir, 'README.md'), 'changed\r\n')
      await write(join(wtDir, 'new [1].txt'), 'new\r\n')
    })
    await message(run)
    await assertFiltered(run)
    assert.equal(git(run.wtDir, 'cat-file', 'blob', 'HEAD:README.md'), 'changed')
    assert.ok((await stat(join(run.wtDir, 'README.md'))).size > 'changed\n'.length)
    run.controller.close()
  })
})
async function crlfWork (wtDir: string): Promise<void> {
  await write(join(wtDir, 'README.md'), 'changed\r\n')
  await write(join(wtDir, 'new [1].txt'), 'new\r\n')
}
// A clean filter without smudge: no checkout gives the content back.
function upper (required: boolean): (dir: string) => Promise<string[]> {
  return async (dir) => {
    const attributes = join(dir, 'attributes')
    await write(attributes, '*.md filter=up\n*.txt filter=up\n')
    return ['[core]', `\tattributesFile = ${attributes}`, '[filter "up"]',
      '\tclean = tr a-z A-Z', `\trequired = ${String(required)}`]
  }
}
void test('line endings core.autocrlf=input does not give back do not differ',
  async () => {
    await withConfig(async () => ['[core]', '\tautocrlf = input'], async () => {
      const run = await start('committing', undefined, undefined, crlfWork)
      await message(run)
      await assertFiltered(run)
      assert.equal(git(run.wtDir, 'cat-file', 'blob', 'HEAD:README.md'), 'changed')
      run.controller.close()
    })
  })
for (const required of [false, true]) {
  const filter = `${required ? 'a required' : 'a'} clean filter without smudge`
  void test(`${filter} does not differ from the approved`, async () => {
    await withConfig(upper(required), async () => {
      const run = await start()
      await message(run)
      await assertFiltered(run)
      assert.equal(git(run.wtDir, 'cat-file', 'blob', 'HEAD:README.md'), 'CHANGED')
      run.controller.close()
    })
  })
  void test(`a hook changing a file under ${filter} pauses the run`, async () => {
    await withConfig(upper(required), async () => {
      const run = await start()
      const path = join(run.wtDir, '.git', 'hooks', 'pre-commit')
      await write(path, '#!/bin/sh\necho hook > README.md\ngit add README.md\n')
      await chmod(path, 0o755)
      await message(run)
      await assertRefused(run, ': README.md;')
      run.controller.close()
    })
  })
}
void test('a file stored with CRLF from the start does not differ', async () => {
  await withConfig(async () => ['[core]', '\tautocrlf = true'], async () => {
    const prepare = async (wtDir: string): Promise<void> => {
      await write(join(wtDir, 'README.md'), 'readme\r\n')
      git(wtDir, '-c', 'core.autocrlf=false', 'commit', '-q', '-a', '-m', 'store CRLF')
    }
    const run = await start('committing', undefined, prepare, crlfWork)
    await message(run)
    assert.equal(run.controller.snapshot.paused, undefined)
    assert.equal(run.controller.snapshot.phase, 'done')
    assert.equal(run.controller.snapshot.committed, true)
    assert.equal(git(run.wtDir, 'rev-list', '--count', `${run.head}..HEAD`), '1')
    assert.equal(committed(run), DIFF_FILES)
    assert.ok(!(await ledger(run)).includes('не закоммичены'))
    assert.equal(git(run.wtDir, 'cat-file', 'blob', 'HEAD:README.md'), 'changed\r')
    run.controller.close()
  })
})
