// cspell:ignore featureonetwo
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { access, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { DirtyWorkTreeError, InvalidArgumentError } from '../src/errors.ts'
import { createWorktree } from '../src/worktree.ts'
import { git, initRepo, tempDir } from './helpers.ts'
const root = await tempDir()
after(async () => { await rm(root, { recursive: true, force: true }) })
async function project (name: string): Promise<string> {
  const dir = await initRepo(join(root, name))
  git(dir, 'checkout', '-q', '-b', 'feature/one-two')
  return dir
}
void test('names come from the branch, the syllables and the root', async () => {
  const main = await project('a')
  const wtRoot = join(root, 'wt-a')
  const head = git(main, 'rev-parse', 'HEAD')
  const result = await createWorktree({
    mainDir: main, repoSyllable: 'rep', taskSyllable: 'tsk', root: wtRoot
  })
  assert.deepEqual(result, {
    branch: 'feature/one-two-tsk',
    wtDir: `${wtRoot}/rep-featureonetwo-tsk`,
    head,
    dirty: []
  })
  assert.equal(git(result.wtDir, 'rev-parse', 'HEAD'), head)
  assert.equal(git(result.wtDir, 'symbolic-ref', '--short', 'HEAD'),
    'feature/one-two-tsk')
})
void test('a taken branch or directory moves both names to the next suffix', async () => {
  const main = await project('b')
  const wtRoot = join(root, 'wt-b')
  const options = {
    mainDir: main, repoSyllable: 'rep', taskSyllable: 'tsk', root: wtRoot
  }
  git(main, 'branch', 'feature/one-two-tsk')
  const second = await createWorktree(options)
  assert.equal(second.branch, 'feature/one-two-tsk-2')
  assert.equal(second.wtDir, `${wtRoot}/rep-featureonetwo-tsk-2`)
  await symlink(join(root, 'missing'), `${wtRoot}/rep-featureonetwo-tsk-3`)
  const fourth = await createWorktree(options)
  assert.equal(fourth.branch, 'feature/one-two-tsk-4')
  assert.equal(fourth.wtDir, `${wtRoot}/rep-featureonetwo-tsk-4`)
})
void test('a dirty main work tree needs allowDirty and stays out', async () => {
  const main = await project('c')
  const options = {
    mainDir: main, repoSyllable: 'rep', taskSyllable: 'tsk', root: join(root, 'wt-c')
  }
  await writeFile(join(main, 'new.txt'), 'new\n')
  await assert.rejects(createWorktree(options), DirtyWorkTreeError)
  const result = await createWorktree({ ...options, allowDirty: true })
  assert.deepEqual(result.dirty, ['?? new.txt'])
  await assert.rejects(access(join(result.wtDir, 'new.txt')))
})
void test('detached HEAD, linked worktrees, subdirectories and bad input are refused',
  async () => {
    const main = await project('d')
    const base = { repoSyllable: 'rep', taskSyllable: 'tsk', root: join(root, 'wt-d') }
    const linked = join(root, 'd-linked')
    git(main, 'worktree', 'add', '-q', '-b', 'side', linked)
    await mkdir(join(main, 'sub'))
    const refused = [linked, join(main, 'sub'), 'relative/path', join(root, 'none')]
    for (const mainDir of refused) {
      await assert.rejects(createWorktree({ ...base, mainDir }), InvalidArgumentError)
    }
    await assert.rejects(
      createWorktree({ ...base, mainDir: main, taskSyllable: 'Bad-1' }),
      InvalidArgumentError)
    git(main, 'checkout', '-q', '--detach')
    await assert.rejects(createWorktree({ ...base, mainDir: main }), InvalidArgumentError)
  })
void test('names are taken under the flock of the root, as in worktree.sh', async () => {
  const main = await project('e')
  const wtRoot = join(root, 'wt-e')
  await mkdir(wtRoot)
  const holder = spawn('flock', [wtRoot, process.execPath, '-e',
    'console.log("locked"); setTimeout(() => {}, 1000)'])
  await once(holder.stdout, 'data')
  const started = Date.now()
  await createWorktree({
    mainDir: main, repoSyllable: 'rep', taskSyllable: 'tsk', root: wtRoot
  })
  assert.ok(Date.now() - started >= 800)
  if (holder.exitCode === null) await once(holder, 'exit')
})
