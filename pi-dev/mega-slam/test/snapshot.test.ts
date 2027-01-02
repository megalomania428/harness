import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { InvalidArgumentError } from '../src/errors.ts'
import { snapshotTree } from '../src/snapshot.ts'
import {
  addSubmodule, git, initRepo, moveSubmodule, tempDir, withEnv, write
} from './helpers.ts'
const root = await tempDir()
after(async () => { await rm(root, { recursive: true, force: true }) })
const report = await readFile(
  new URL('../src/templates/common/report.md', import.meta.url), 'utf8')
// The snapshot, after the command of the report template has printed the same hash.
function treeCommand (main: string): string {
  const command = /печатает команда `([^`]+)`/.exec(report)?.[1]
  assert.ok(command !== undefined)
  return command.replaceAll('{{wt_dir}}', main)
}

async function bothTrees (main: string): Promise<string> {
  const printed = execFileSync('sh', ['-c', treeCommand(main)], { encoding: 'utf8' })
  const hash = await snapshotTree(main)
  assert.equal(printed, `${hash}\n`)
  return hash
}
async function withSubmodules (name: string, ...paths: string[]): Promise<string> {
  const main = await initRepo(join(root, name))
  for (const path of paths) await addSubmodule(main, 'gitmodules', path)
  return main
}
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
void test('a moved submodule counts with ignore=all in .gitmodules', async () => {
  const paths = ['sub', 'with space', '[x]', 'dir/sub']
  const main = await withSubmodules('moved', ...paths)
  for (const path of paths) await moveSubmodule(main, path)
  const index = await readFile(join(main, '.git', 'index'))
  const hash = await bothTrees(main)
  for (const path of paths) {
    assert.equal(git(main, 'rev-parse', `${hash}:${path}`),
      git(join(main, path), 'rev-parse', 'HEAD'), path)
  }
  assert.deepEqual(await readFile(join(main, '.git', 'index')), index)
})
void test('a deleted submodule leaves the snapshot, an empty one stays', async () => {
  const main = await withSubmodules('deleted', 'empty', 'gone')
  await rm(join(main, 'empty'), { recursive: true })
  await rm(join(main, 'gone'), { recursive: true })
  await mkdir(join(main, 'empty'))
  const hash = await bothTrees(main)
  assert.deepEqual(git(main, 'ls-tree', '--name-only', hash).split('\n'),
    ['.gitmodules', 'README.md', 'empty'])
  assert.equal(git(main, 'rev-parse', `${hash}:empty`),
    git(main, 'rev-parse', 'HEAD:empty'))
})
void test('a plain directory in place of a submodule keeps its commit', async () => {
  const main = await withSubmodules('plain', 'sub')
  await rm(join(main, 'sub'), { recursive: true })
  await write(join(main, '.gitignore'), '*.secret\n')
  await write(join(main, 'sub', 'plain.txt'), 'plain\n')
  await write(join(main, 'sub', 'a.secret'), 'secret\n')
  const hash = await bothTrees(main)
  assert.deepEqual(git(main, 'ls-tree', '-r', '--name-only', hash).split('\n'),
    ['.gitignore', '.gitmodules', 'README.md', 'sub'])
  assert.equal(git(main, 'rev-parse', `${hash}:sub`), git(main, 'rev-parse', 'HEAD:sub'))
})

// Only the directory "in" and the files of the root stay checked out.
async function sparseRepo (name: string, ...submodules: string[]): Promise<string> {
  const main = await initRepo(join(root, name), { 'in/a': 'a\n', 'out/b': 'b\n' })
  for (const path of submodules) await addSubmodule(main, 'gitmodules', path)
  git(main, 'sparse-checkout', 'set', 'in')
  return main
}

void test('a sparse checkout without changes gives the tree of HEAD', async () => {
  const main = await sparseRepo('sparse', 'libs/sub')
  await rm(join(main, 'libs'), { recursive: true, force: true })
  await assert.rejects(readFile(join(main, 'out', 'b')), { code: 'ENOENT' })
  assert.equal(await bothTrees(main), git(main, 'rev-parse', 'HEAD^{tree}'))
})

void test('a changed file outside the sparse checkout keeps its blob', async () => {
  const main = await sparseRepo('sparse-file')
  await write(join(main, 'out', 'b'), 'changed\n')
  assert.equal(await bothTrees(main), git(main, 'rev-parse', 'HEAD^{tree}'))
})

void test('a moved submodule inside the sparse checkout counts', async () => {
  const paths = ['in/with [space', 'in/with\ttab']
  const main = await sparseRepo('sparse-moved', ...paths)
  for (const path of paths) await moveSubmodule(main, path)
  const hash = await bothTrees(main)
  for (const path of paths) {
    assert.equal(git(main, 'rev-parse', `${hash}:${path}`),
      git(join(main, path), 'rev-parse', 'HEAD'), path)
  }
})

void test('a temporary index that stays fails the tree command', async () => {
  const main = await initRepo(join(root, 'stays'))
  const bin = join(root, 'stays-bin')
  await write(join(bin, 'rm'), '#!/bin/sh\nexit 1\n')
  await chmod(join(bin, 'rm'), 0o755)
  const run = spawnSync('sh', ['-c', treeCommand(main)],
    { env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}` } })
  assert.equal(run.status, 1)
})
