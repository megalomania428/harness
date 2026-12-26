import assert from 'node:assert/strict'
import { rm } from 'node:fs/promises'
import { after, test } from 'node:test'
import { StepFailedError } from '../src/errors.ts'
import { lockDir } from '../src/lock.ts'
import { tempDir, withEnv } from './helpers.ts'
const root = await tempDir()
after(async () => { await rm(root, { recursive: true, force: true }) })
void test('a second lock of a directory waits for the first to close', async () => {
  const first = await lockDir(root)
  let second = false
  const waiting = lockDir(root).then((handle) => {
    second = true
    return handle
  })
  await new Promise((resolve) => setTimeout(resolve, 300))
  assert.equal(second, false)
  await first.close()
  await (await waiting).close()
  assert.equal(second, true)
})
void test('a missing flock fails the step', async () => {
  await withEnv({ PATH: root }, async () => {
    await assert.rejects(lockDir(root), StepFailedError)
  })
})
