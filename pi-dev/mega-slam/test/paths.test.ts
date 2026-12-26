import assert from 'node:assert/strict'
import { chmod, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { StepFailedError } from '../src/errors.ts'
import { pathExists, writeOutput } from '../src/paths.ts'
import { tempDir } from './helpers.ts'
const root = await tempDir()
after(async () => { await rm(root, { recursive: true, force: true }) })
// A new empty directory for one test, so its listing shows what the call left.
async function testDir (name: string): Promise<string> {
  const dir = join(root, name)
  await mkdir(dir)
  return dir
}
void test('a kept output holds what write wrote and nothing else is left', async () => {
  const dir = await testDir('kept')
  const out = join(dir, 'out.txt')
  assert.equal(await writeOutput(out, async (handle) => {
    await handle.write('text\n')
    return true
  }), true)
  assert.equal(await readFile(out, 'utf8'), 'text\n')
  assert.deepEqual(await readdir(dir), ['out.txt'])
})
void test('the output appears only after write returns', async () => {
  const dir = await testDir('late')
  const out = join(dir, 'out.txt')
  await writeOutput(out, async (handle) => {
    await handle.write('text\n')
    assert.equal(await pathExists(out), false)
    return true
  })
  assert.equal(await readFile(out, 'utf8'), 'text\n')
})
void test('a write that returns false leaves nothing', async () => {
  const dir = await testDir('dropped')
  assert.equal(await writeOutput(join(dir, 'out.txt'), async () => false), false)
  assert.deepEqual(await readdir(dir), [])
})
void test('a failed write leaves nothing and keeps its error', async () => {
  const dir = await testDir('write')
  const failure = new Error('write failed')
  await assert.rejects(writeOutput(join(dir, 'out.txt'), async (handle) => {
    await handle.write('partial\n')
    throw failure
  }), (error) => error === failure)
  assert.deepEqual(await readdir(dir), [])
})
void test('a failed close leaves nothing and fails the step', async () => {
  const dir = await testDir('close')
  await assert.rejects(writeOutput(join(dir, 'out.txt'), async (handle) => {
    await handle.write('text\n')
    const close = handle.close.bind(handle)
    handle.close = async () => {
      await close()
      throw new Error('close failed')
    }
    return true
  }), StepFailedError)
  assert.deepEqual(await readdir(dir), [])
})
void test('an existing output fails the step and stays as it was', async () => {
  const dir = await testDir('existing')
  const out = join(dir, 'out.txt')
  await writeFile(out, 'first\n')
  await assert.rejects(writeOutput(out, async () => true), StepFailedError)
  assert.equal(await readFile(out, 'utf8'), 'first\n')
  assert.deepEqual(await readdir(dir), ['out.txt'])
})
void test('a file put at the output during the call is neither replaced nor removed',
  async () => {
    const dir = await testDir('foreign')
    const out = join(dir, 'out.txt')
    const side = join(dir, 'side.txt')
    const putForeign = async (): Promise<void> => {
      await writeFile(side, 'foreign\n')
      await rename(side, out)
    }
    await assert.rejects(writeOutput(out, async (handle) => {
      await handle.write('ours\n')
      await putForeign()
      return true
    }), StepFailedError)
    assert.equal(await readFile(out, 'utf8'), 'foreign\n')
    await rm(out)
    const failure = new Error('write failed')
    await assert.rejects(writeOutput(out, async () => {
      await putForeign()
      throw failure
    }), (error) => error === failure)
    assert.equal(await readFile(out, 'utf8'), 'foreign\n')
    assert.deepEqual(await readdir(dir), ['out.txt'])
  })
void test('an output name of 250 bytes is written', async () => {
  const dir = await testDir('long')
  const name = `${'n'.repeat(246)}.txt`
  assert.equal(await writeOutput(join(dir, name), async (handle) => {
    await handle.write('text\n')
    return true
  }), true)
  assert.equal(await readFile(join(dir, name), 'utf8'), 'text\n')
  assert.deepEqual(await readdir(dir), [name])
})
void test('a directory that refuses the output fails the step',
  { skip: process.getuid?.() === 0 }, async () => {
    const dir = await testDir('locked')
    await chmod(dir, 0o555)
    try {
      await assert.rejects(writeOutput(join(dir, 'out.txt'), async () => true),
        StepFailedError)
    } finally {
      await chmod(dir, 0o755)
    }
  })
