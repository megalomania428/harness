import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFile, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { tempDir } from './helpers.ts'
const PACKAGE = dirname(dirname(fileURLToPath(import.meta.url)))
const root = await tempDir()
after(async () => { await rm(root, { recursive: true, force: true }) })
// plan.ts keeps durations.json next to its own stand/, so the test runs a copy of it in
// a stand of one scenario.
async function stand (): Promise<string> {
  await writeFile(join(root, 'package.json'), '{ "type": "module" }\n')
  await mkdir(join(root, 'stand', 'lib'), { recursive: true })
  await mkdir(join(root, 'stand', 'core'))
  await writeFile(join(root, 'stand', 'core', 'a.tui.test.ts'), '')
  const plan = join(root, 'stand', 'lib', 'plan.ts')
  await copyFile(join(PACKAGE, 'stand', 'lib', 'plan.ts'), plan)
  return plan
}
const record = (plan: string, tsv: string): number | null =>
  spawnSync(process.execPath, [plan, 'record', tsv]).status
void test('a record cut short leaves durations.json whole', async () => {
  const plan = await stand()
  const durations = join(root, 'stand', 'durations.json')
  const before = '{\n  "core/a.tui.test.ts": 10\n}\n'
  await writeFile(durations, before)
  const tsv = join(root, 'durations.tsv')
  await writeFile(tsv, 'core/a.tui.test.ts\t20\n')
  // A directory in the place of the temporary file fails the write as a full disk does.
  await mkdir(`${durations}.tmp`)
  assert.notEqual(record(plan, tsv), 0)
  assert.equal(await readFile(durations, 'utf8'), before)
  await rm(`${durations}.tmp`, { recursive: true })
  assert.equal(record(plan, tsv), 0)
  assert.deepEqual(JSON.parse(await readFile(durations, 'utf8')),
    { 'core/a.tui.test.ts': 20 })
  // The rename leaves no temporary file behind.
  assert.deepEqual((await readdir(join(root, 'stand'))).sort(),
    ['core', 'durations.json', 'lib'])
})
