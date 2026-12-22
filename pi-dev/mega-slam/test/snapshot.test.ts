import assert from 'node:assert/strict'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { InvalidArgumentError } from '../src/errors.ts'
import { snapshotTree } from '../src/snapshot.ts'
import { git, initRepo, tempDir, withEnv, write } from './helpers.ts'
const root = await tempDir()
after(async () => { await rm(root, { recursive: true, force: true }) })
void test('a TMPDIR inside the work tree does not enter the snapshot', async () => {
  const main = await initRepo(join(root, 'tmpdir'))
  await mkdir(join(main, 'tmp'))
  await withEnv({ TMPDIR: join(main, 'tmp') }, async () => {
    assert.equal(await snapshotTree(main), git(main, 'rev-parse', 'HEAD^{tree}'))
  })
})
void test('modified, deleted and untracked files count, ignored do not', async () => {
  const main = await initRepo(join(root, 'a'), {
    'keep.txt': 'keep\n', 'gone.txt': 'gone\n', '.gitignore': 'ignored.txt\n'
  })
  await writeFile(join(main, 'keep.txt'), 'changed\n')
  await rm(join(main, 'gone.txt'))
  await writeFile(join(main, 'new.txt'), 'new\n')
  await writeFile(join(main, 'ignored.txt'), 'ignored\n')
  git(main, 'add', 'new.txt')
  const index = await readFile(join(main, '.git', 'index'))
  const head = git(main, 'rev-parse', 'HEAD')
  const status = git(main, 'status', '--porcelain')
  const hash = await snapshotTree(main)
  assert.deepEqual(git(main, 'ls-tree', '--name-only', hash).split('\n'),
    ['.gitignore', 'keep.txt', 'new.txt'])
  assert.equal(git(main, 'cat-file', '-p', `${hash}:keep.txt`), 'changed')
  assert.deepEqual(await readFile(join(main, '.git', 'index')), index)
  assert.equal(git(main, 'rev-parse', 'HEAD'), head)
  assert.equal(git(main, 'status', '--porcelain'), status)
})
void test('a clean work tree gives the tree of HEAD', async () => {
  const main = await initRepo(join(root, 'b'))
  assert.equal(await snapshotTree(main), git(main, 'rev-parse', 'HEAD^{tree}'))
})
void test('ignore files of the user and an inherited index do not count', async () => {
  const main = await initRepo(join(root, 'c'))
  const config = join(root, 'c-gitconfig')
  await writeFile(join(root, 'c-excludes'), 'user.txt\n')
  await writeFile(config, `[core]\n\texcludesFile = ${join(root, 'c-excludes')}\n`)
  await write(join(root, 'c-xdg', 'git', 'ignore'), 'xdg.txt\n')
  await writeFile(join(main, 'user.txt'), 'user\n')
  await writeFile(join(main, 'xdg.txt'), 'xdg\n')
  const env = {
    GIT_CONFIG_GLOBAL: config,
    XDG_CONFIG_HOME: join(root, 'c-xdg'),
    GIT_INDEX_FILE: join(root, 'c-index')
  }
  await withEnv(env, async () => {
    const hash = await snapshotTree(main)
    assert.deepEqual(git(main, 'ls-tree', '--name-only', hash).split('\n'),
      ['README.md', 'user.txt', 'xdg.txt'])
  })
})
void test('a relative path, a missing directory and a subdirectory fail', async () => {
  const main = await initRepo(join(root, 'd'))
  await mkdir(join(main, 'sub'))
  for (const dir of ['relative', join(root, 'none'), join(main, 'sub')]) {
    await assert.rejects(snapshotTree(dir), InvalidArgumentError)
  }
})
void test('inherited GIT_DIR or GIT_WORK_TREE change no check or hash', async () => {
  const main = await initRepo(join(root, 'e'))
  const other = await initRepo(join(root, 'e-other'), { 'other.txt': 'other\n' })
  await mkdir(join(main, 'sub'))
  const expected = await snapshotTree(main)
  await withEnv({ GIT_DIR: join(other, '.git') }, async () => {
    assert.equal(await snapshotTree(main), expected)
    await assert.rejects(snapshotTree(join(main, 'sub')), InvalidArgumentError)
  })
  await withEnv({ GIT_WORK_TREE: other }, async () => {
    assert.equal(await snapshotTree(main), expected)
  })
})
