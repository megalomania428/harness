// cspell:ignore notrun
import assert from 'node:assert/strict'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { InvalidArgumentError } from '../src/errors.ts'
import { findPrecedents, formatPrecedents } from '../src/precedents.ts'
import { tempDir, write } from './helpers.ts'
const root = await tempDir()
after(async () => { await rm(root, { recursive: true, force: true }) })
const specsRepo = join(root, 'specs')
const files: Record<string, string> = {
  'raven/harness/20261220-01-own/task.md': 'Тесты пакета\nother\n',
  'raven/other/20261221-02-new/decisions.md': 'first\nТЕСТЫ done\n',
  'raven/other/topic/20261221-02-alpha/task.md': 'nothing\n',
  'raven/other/20261221-02-new/sub/20261221-03-inner/task.md': 'тесты nested\n',
  'raven/harness/20261221-05-current/task.md': 'тесты current\n',
  '.git/raven/x/20261221-09-git/task.md': 'тесты git\n',
  'raven/notrun/task.md': 'тесты not a run\n',
  '20261221-07-root/task.md': 'тесты at the root\n',
  'raven/other/20261221-04-notes/notes.md': 'тесты elsewhere\n'
}
for (const [path, text] of Object.entries(files)) await write(join(specsRepo, path), text)
const base = {
  project: 'raven/harness', exclude: 'raven/harness/20261221-05-current/', specsRepo
}
void test('runs come newest first, own ones marked, nested and excluded ones left out',
  async () => {
    const runs = await findPrecedents(base)
    assert.equal(formatPrecedents(runs), [
      '  20261221-02 raven/other/20261221-02-new',
      '  20261221-02 raven/other/topic/20261221-02-alpha',
      '* 20261220-01 raven/harness/20261220-01-own'
    ].join('\n') + '\n')
    assert.deepEqual(runs.map((run) => [run.date, run.number, run.own]),
      [['20261221', '02', false], ['20261221', '02', false], ['20261220', '01', true]])
  })
void test('keywords match lines regardless of case, Cyrillic included', async () => {
  const runs = await findPrecedents({ ...base, keywords: ['тесты', 'NOTHING-ELSE'] })
  assert.equal(formatPrecedents(runs), [
    '  20261221-02 raven/other/20261221-02-new',
    '    decisions.md:2:ТЕСТЫ done',
    '* 20261220-01 raven/harness/20261220-01-own',
    '    task.md:1:Тесты пакета'
  ].join('\n') + '\n')
})
void test('bad projects, excludes, keywords and repositories are refused', async () => {
  const cases = [
    { ...base, project: 'raven' },
    { ...base, exclude: '/abs/run' },
    { ...base, keywords: ['ok', ''] },
    { ...base, specsRepo: join(root, 'missing') }
  ]
  for (const options of cases) {
    await assert.rejects(findPrecedents(options), InvalidArgumentError)
  }
})
