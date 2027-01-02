// cspell:ignore gpgsign
import assert from 'node:assert/strict'
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { commitProject, commitRunDir } from '../src/commit.ts'
import { InvalidArgumentError, StepFailedError } from '../src/errors.ts'
import {
  addSubmodule, git, initRepo, moveSubmodule, tempDir, withEnv, write
} from './helpers.ts'
const root = await tempDir()
after(async () => { await rm(root, { recursive: true, force: true }) })
// Signing would fail: commits must not sign whatever the repository asks for.
async function signingRepo (name: string): Promise<string> {
  const dir = await initRepo(join(root, name))
  git(dir, 'config', 'commit.gpgsign', 'true')
  git(dir, 'config', 'gpg.program', 'false')
  return dir
}
function committed (dir: string): string[] {
  return git(dir, 'show', '--name-only', '--format=', 'HEAD').split('\n')
}
void test('a run directory is committed alone, first as add and then as update',
  async () => {
    const specsRepo = await signingRepo('specs')
    const rel = 'raven/harness/mega-slam/20261221-01-task'
    const run = join(specsRepo, rel)
    await write(join(run, 'task.md'), 'task\n')
    await write(join(specsRepo, 'other.txt'), 'other\n')
    git(specsRepo, 'add', 'other.txt')
    const first = await commitRunDir(`${run}/`, { specsRepo })
    assert.equal(first, git(specsRepo, 'rev-parse', 'HEAD'))
    assert.equal(git(specsRepo, 'log', '-1', '--format=%s'), `add ${rel} spec`)
    assert.deepEqual(committed(specsRepo), [`${rel}/task.md`])
    assert.equal(git(specsRepo, 'diff', '--cached', '--name-only'), 'other.txt')
    await writeFile(join(run, 'task.md'), 'task 2\n')
    await commitRunDir(run, { specsRepo })
    assert.equal(git(specsRepo, 'log', '-1', '--format=%s'), `update ${rel} spec`)
    assert.equal(await commitRunDir(run, { specsRepo }), undefined)
  })
void test('the first run directory of a repository without commits is added',
  async () => {
    const specsRepo = join(root, 'unborn')
    await mkdir(specsRepo)
    git(specsRepo, 'init', '-q', '-b', 'master')
    const rel = 'raven/harness/mega-slam/20261221-01-task'
    await write(join(specsRepo, rel, 'task.md'), 'task\n')
    const first = await commitRunDir(join(specsRepo, rel), { specsRepo })
    assert.equal(first, git(specsRepo, 'rev-parse', 'HEAD'))
    assert.equal(git(specsRepo, 'log', '--format=%s'), `add ${rel} spec`)
    assert.deepEqual(committed(specsRepo), [`${rel}/task.md`])
  })
void test('run directories off the pattern or the repository are refused', async () => {
  const specsRepo = await signingRepo('specs2')
  await write(join(specsRepo, 'raven/x/notes/task.md'), 'x\n')
  await write(join(root, 'outside', 'raven/x/20261221-01-a', 'task.md'), 'x\n')
  await write(join(specsRepo, 'x/20261221-03-c', 'task.md'), 'x\n')
  await symlink(join(specsRepo, 'raven/x/notes'),
    join(specsRepo, 'raven/x/20261221-02-b'))
  const bad = [
    join(specsRepo, 'raven/x/notes'),
    join(root, 'outside', 'raven/x/20261221-01-a'),
    join(specsRepo, 'raven/x/20261221-02-b'),
    `${specsRepo}/raven/../x/20261221-03-c`
  ]
  for (const run of bad) {
    await assert.rejects(commitRunDir(run, { specsRepo }), InvalidArgumentError)
  }
})
void test('a commit is by the author of the git configuration', async () => {
  const main = await signingRepo('author')
  git(main, 'config', 'user.name', 'Owner')
  git(main, 'config', 'user.email', 'owner@example.com')
  await writeFile(join(main, 'a.txt'), 'a\n')
  const fixed = ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME',
    'GIT_COMMITTER_EMAIL']
  // withEnv restores the identity of the fixtures, which would win over the config.
  await withEnv(Object.fromEntries(fixed.map((name) => [name, ''])), async () => {
    for (const name of fixed) Reflect.deleteProperty(process.env, name)
    await commitProject(main, 'by the owner')
  })
  assert.equal(git(main, 'log', '-1', '--format=%an <%ae>, %cn <%ce>'),
    'Owner <owner@example.com>, Owner <owner@example.com>')
})
void test('the project commit takes only the given paths or all changes', async () => {
  const main = await signingRepo('project')
  await writeFile(join(main, 'a.txt'), 'a\n')
  await writeFile(join(main, 'b.txt'), 'b\n')
  await writeFile(join(main, 'c.txt'), 'c\n')
  git(main, 'add', 'c.txt')
  const sha = await commitProject(main, 'only a', ['a.txt'])
  assert.equal(sha, git(main, 'rev-parse', 'HEAD'))
  assert.deepEqual(committed(main), ['a.txt'])
  assert.equal(git(main, 'diff', '--cached', '--name-only'), 'c.txt')
  await commitProject(main, 'the rest')
  assert.deepEqual(committed(main), ['b.txt', 'c.txt'])
  await assert.rejects(commitProject(main, 'nothing'), StepFailedError)
})
void test('the project commit takes paths literally, not as patterns', async () => {
  const main = await initRepo(join(root, 'literal'), {
    '[id].tsx': 'a\n', 'i.tsx': 'b\n'
  })
  await writeFile(join(main, '[id].tsx'), 'a 2\n')
  await writeFile(join(main, 'i.tsx'), 'b 2\n')
  await commitProject(main, 'only the route', ['[id].tsx'])
  assert.deepEqual(committed(main), ['[id].tsx'])
  assert.equal(git(main, 'status', '--porcelain'), ' M i.tsx')
})
for (const paths of [[], ['sub']]) {
  void test(`a lone submodule move is committed, paths: ${paths.length}`, async () => {
    const main = await initRepo(join(root, `move-${paths.length}`))
    await addSubmodule(main)
    await moveSubmodule(main)
    await commitProject(main, 'move', paths)
    assert.equal(git(main, 'rev-parse', 'HEAD:sub'),
      git(join(main, 'sub'), 'rev-parse', 'HEAD'))
    assert.equal(git(main, 'status', '--porcelain', '--ignore-submodules=none'), '')
  })
}
void test('the project commit takes only the submodules of its paths', async () => {
  const main = await initRepo(join(root, 'two'))
  for (const path of ['one', 'two']) {
    await addSubmodule(main, 'gitmodules', path)
    await moveSubmodule(main, path)
  }
  await commitProject(main, 'only one', ['one'])
  assert.equal(git(main, 'rev-parse', 'HEAD:one'),
    git(join(main, 'one'), 'rev-parse', 'HEAD'))
  assert.equal(git(main, 'rev-parse', 'HEAD:two'), git(main, 'rev-parse', 'HEAD~:two'))
  assert.equal(git(main, 'rev-parse', ':two'), git(main, 'rev-parse', 'HEAD~:two'))
})
void test('a changed file outside the sparse checkout does not stop the commit',
  async () => {
    const main = await initRepo(join(root, 'sparse'), { 'in/a': 'a\n', 'out/b': 'b\n' })
    git(main, 'sparse-checkout', 'set', 'in')
    await write(join(main, 'out', 'b'), 'changed\n')
    await write(join(main, 'in', 'a'), 'a 2\n')
    await commitProject(main, 'inside')
    assert.deepEqual(committed(main), ['in/a'])
  })

void test('ignored files in place of a removed submodule stay out', async () => {
  const main = await initRepo(join(root, 'replaced'), { '.gitignore': '*.secret\n' })
  await addSubmodule(main)
  git(main, 'rm', '-q', '--cached', 'sub')
  await rm(join(main, 'sub'), { recursive: true })
  await write(join(main, 'sub', 'plain.txt'), 'plain\n')
  await write(join(main, 'sub', 'a.secret'), 'secret\n')
  await commitProject(main, 'replace')
  assert.deepEqual(git(main, 'ls-tree', '-r', '--name-only', 'HEAD').split('\n'),
    ['.gitignore', '.gitmodules', 'sub/plain.txt'])
})
void test('bad messages, paths and work trees are refused', async () => {
  const main = await signingRepo('project2')
  await writeFile(join(main, 'a.txt'), 'a\n')
  for (const message of ['', ' \t', 'a\nb', 'a\rb']) {
    await assert.rejects(commitProject(main, message), InvalidArgumentError)
  }
  for (const path of ['', '/abs']) {
    await assert.rejects(commitProject(main, 'msg', [path]), InvalidArgumentError)
  }
  await assert.rejects(commitProject('relative', 'msg'), InvalidArgumentError)
})
