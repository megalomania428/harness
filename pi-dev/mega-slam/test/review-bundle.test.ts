// cspell:ignore tnoprefix
import assert from 'node:assert/strict'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { InvalidArgumentError } from '../src/errors.ts'
import { writeReviewBundle } from '../src/review-bundle.ts'
import { git, initRepo, tempDir, withEnv } from './helpers.ts'
const root = await tempDir()
after(async () => { await rm(root, { recursive: true, force: true }) })
const lines = Array.from({ length: 30 }, (_, i) => `line ${String(i + 1)}\n`)
// A quote and a backslash in the path need C-quoting in objects/info/alternates.
const main = await initRepo(join(root, 'a"b\\c'), { 'data.txt': lines.join('') })
const from = git(main, 'rev-parse', 'HEAD^{tree}')
lines[14] = 'changed 15\n'
await writeFile(join(main, 'data.txt'), lines.join(''))
git(main, 'commit', '-q', '-am', 'change')
const to = git(main, 'rev-parse', 'HEAD^{tree}')
const STAT = ' data.txt | 2 +-\n 1 file changed, 1 insertion(+), 1 deletion(-)\n'
void test('the bundle is the stat and the diff with ten lines of context', async () => {
  const out = join(root, 'one.patch')
  assert.equal(await writeReviewBundle({ workTree: main, from, to, out }), out)
  const text = await readFile(out, 'utf8')
  assert.ok(text.startsWith(STAT + 'diff --git a/data.txt b/data.txt\n'))
  assert.ok(text.includes('@@ -5,21 +5,21 @@'))
  assert.ok(text.includes('-line 15\n+changed 15\n'))
})
void test('diff settings and variables of the user do not count', async () => {
  const config = join(root, 'gitconfig')
  await writeFile(config, '[diff]\n\tnoprefix = true\n\tcontext = 1\n')
  const env = {
    GIT_CONFIG_GLOBAL: config, GIT_EXTERNAL_DIFF: 'false', GIT_DIFF_OPTS: '-u1'
  }
  await withEnv(env, async () => {
    const out = join(root, 'two.patch')
    await writeReviewBundle({ workTree: main, from, to, out })
    const text = await readFile(out, 'utf8')
    assert.ok(text.startsWith(STAT + 'diff --git a/data.txt b/data.txt\n'))
    assert.ok(text.includes('@@ -5,21 +5,21 @@'))
  })
})
void test('an existing output stays and bad hashes are refused', async () => {
  const out = join(root, 'kept.patch')
  await writeFile(out, 'keep\n')
  await assert.rejects(writeReviewBundle({ workTree: main, from, to, out }),
    InvalidArgumentError)
  assert.equal(await readFile(out, 'utf8'), 'keep\n')
  const blob = git(main, 'rev-parse', 'HEAD:data.txt')
  const fresh = join(root, 'fresh.patch')
  for (const hash of [from.slice(0, 12), blob, 'f'.repeat(40)]) {
    await assert.rejects(
      writeReviewBundle({ workTree: main, from: hash, to, out: fresh }),
      InvalidArgumentError)
  }
  await assert.rejects(writeReviewBundle({ workTree: main, from, to, out: 'rel.patch' }),
    InvalidArgumentError)
  await assert.rejects(readFile(fresh))
})
