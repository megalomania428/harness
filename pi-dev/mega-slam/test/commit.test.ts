// cspell:ignore gpgsign
import assert from 'node:assert/strict'
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { commitProject, commitRunDir } from '../src/commit.ts'
import { InvalidArgumentError, StepFailedError } from '../src/errors.ts'
import { git, initRepo, tempDir, write } from './helpers.ts'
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
