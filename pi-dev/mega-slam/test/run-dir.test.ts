import assert from 'node:assert/strict'
import { mkdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { InvalidArgumentError, StepFailedError } from '../src/errors.ts'
import { createRunDir, DEFAULT_SPECS_REPO } from '../src/run-dir.ts'
import { git, initRepo, tempDir, withEnv, write } from './helpers.ts'
const root = await tempDir()
after(async () => { await rm(root, { recursive: true, force: true }) })
const main = await initRepo(join(root, 'owner', 'project'))
const specsRepo = join(root, 'specs')
const now = new Date(2026, 11, 21, 23, 30)
void test('the first run of the day is 01 under owner/repo/topic', async () => {
  const rel = await createRunDir({
    mainDir: main, specsRepo, slug: 'first-task', topic: 'one', now
  })
  assert.equal(rel, 'owner/project/one/20261221-01-first-task')
  assert.ok((await stat(join(specsRepo, rel))).isDirectory())
})
void test('the next number follows the largest run directory of the day', async () => {
  const parent = join(specsRepo, 'owner', 'project', 'two')
  await mkdir(join(parent, '20261221-03-old'), { recursive: true })
  await mkdir(join(parent, '20261220-09-yesterday'))
  await mkdir(join(parent, '20261221-x7-bad'))
  await mkdir(join(parent, 'other'))
  await symlink(join(parent, 'other'), join(parent, '20261221-05-link'))
  await writeFile(join(parent, '20261221-08-file'), '')
  await mkdir(join(main, 'sub'))
  const rel = await createRunDir({
    mainDir: join(main, 'sub'), specsRepo, slug: 'next', topic: 'two', now
  })
  assert.equal(rel, 'owner/project/two/20261221-06-next')
})
void test('bad short names and topics are refused', async () => {
  for (const [slug, topic] of [['Bad', ''], ['a--b', ''], ['a-', ''], ['ok', 'x/y']]) {
    await assert.rejects(createRunDir({ mainDir: main, specsRepo, slug, topic, now }),
      InvalidArgumentError)
  }
})
void test('a linked worktree is refused, a non-repository fails the step', async () => {
  const linked = join(root, 'linked')
  git(main, 'worktree', 'add', '-q', '-b', 'side', linked)
  await assert.rejects(createRunDir({ mainDir: linked, specsRepo, slug: 'x', now }),
    InvalidArgumentError)
  await mkdir(join(root, 'plain'))
  await assert.rejects(
    createRunDir({ mainDir: join(root, 'plain'), specsRepo, slug: 'x' }), StepFailedError)
})
void test('a day has at most 99 runs and a file in the way fails the step', async () => {
  const three = join(specsRepo, 'owner', 'project', 'three')
  await mkdir(join(three, '20261221-99-last'), { recursive: true })
  await assert.rejects(
    createRunDir({ mainDir: main, specsRepo, slug: 'more', topic: 'three', now }),
    StepFailedError)
  await write(join(specsRepo, 'owner', 'project', 'four', '20261221-01-same'), '')
  await assert.rejects(
    createRunDir({ mainDir: main, specsRepo, slug: 'same', topic: 'four', now }),
    StepFailedError)
})
void test('parallel calls get different numbers', async () => {
  const slugs = ['par-a', 'par-b', 'par-c', 'par-d', 'par-e']
  const rels = await Promise.all(slugs.map(async (slug) =>
    await createRunDir({ mainDir: main, specsRepo, slug, topic: 'five', now })))
  const numbers = rels.map((rel) => rel.split('/').at(-1)?.slice(9, 11) ?? '').sort()
  assert.deepEqual(numbers, ['01', '02', '03', '04', '05'])
})
void test('the specs repository has a fixed default', () => {
  assert.equal(DEFAULT_SPECS_REPO, '/workspace/vscode/agent/man4llm')
})
void test('without specsRepo the run goes to SPECS_REPO', async () => {
  const fromEnv = join(root, 'env-specs')
  await withEnv({ SPECS_REPO: fromEnv }, async () => {
    const rel = await createRunDir({ mainDir: main, slug: 'env', topic: 'six', now })
    assert.equal(rel, 'owner/project/six/20261221-01-env')
    assert.ok((await stat(join(fromEnv, rel))).isDirectory())
  })
})
