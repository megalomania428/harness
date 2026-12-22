// cspell:ignore bytewise rfiles
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  chmod, mkdir, open, readFile, rm, symlink, type FileHandle
} from 'node:fs/promises'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { InvalidArgumentError, StepFailedError } from '../src/errors.ts'
import { manifest as guardedManifest } from '../src/index.ts'
import {
  baseHashes, manifest, writeChanges, writeReplaceDiff
} from '../src/spec-files.ts'
import { tempDir, write } from './helpers.ts'
const root = await tempDir()
after(async () => { await rm(root, { recursive: true, force: true }) })
function sum (text: string): string {
  return createHash('sha256').update(text).digest('hex')
}
void test('the manifest is sorted bytewise and escapes backslashes and CR', async () => {
  const dir = join(root, 'files')
  for (const name of ['b.txt', 'a/z.txt', 'A.txt', 'back\\slash.txt', 'cr\r.txt']) {
    await write(join(dir, name), name)
  }
  assert.equal(await manifest(dir), [
    `${sum('A.txt')}  A.txt`,
    `${sum('a/z.txt')}  a/z.txt`,
    `${sum('b.txt')}  b.txt`,
    `\\${sum('back\\slash.txt')}  back\\\\slash.txt`,
    `\\${sum('cr\r.txt')}  cr\\r.txt`
  ].join('\n') + '\n')
})
void test('links, empty directories, newlines in names and empty sets are refused',
  async () => {
    const cases: Record<string, () => Promise<void>> = {
      link: async () => { await symlink('/etc/hostname', join(root, 'link', 'x')) },
      empty: async () => { await mkdir(join(root, 'empty', 'sub')) },
      newline: async () => { await write(join(root, 'newline', 'a\nb'), '') },
      none: async () => {}
    }
    for (const [name, prepare] of Object.entries(cases)) {
      await mkdir(join(root, name))
      await prepare()
      await assert.rejects(manifest(join(root, name)), InvalidArgumentError)
    }
    await assert.rejects(manifest('relative'), InvalidArgumentError)
  })
void test('the base gives the hash of a replaced file and absent for a new one',
  async () => {
    const tree = join(root, 'tree')
    const dir = join(root, 'attach')
    await write(join(tree, 'a', 'z.txt'), 'old\n')
    await write(join(dir, 'a', 'z.txt'), 'new\n')
    await write(join(dir, 'b.txt'), 'new\n')
    assert.equal(await baseHashes(tree, dir), `${sum('old\n')}  a/z.txt\nabsent  b.txt\n`)
    await write(join(root, 'real', 'c.txt'), 'x\n')
    await symlink(join(root, 'real'), join(tree, 'linked'))
    await write(join(dir, 'linked', 'c.txt'), 'y\n')
    await assert.rejects(baseHashes(tree, dir), InvalidArgumentError)
  })
void test('the replace diff covers only files that exist in the work tree', async () => {
  const tree = join(root, 'rtree')
  const dir = join(root, 'rfiles')
  await write(join(tree, 'keep.txt'), 'old\n')
  await write(join(dir, 'keep.txt'), 'new\n')
  await write(join(dir, 'new.txt'), 'added\n')
  const out = join(root, 'replace.diff')
  assert.equal(await writeReplaceDiff(tree, dir, out), true)
  assert.equal(await readFile(out, 'utf8'),
    '--- a/keep.txt\n+++ b/keep.txt\n@@ -1,1 +1,1 @@\n-old\n+new\n')
  await assert.rejects(writeReplaceDiff(tree, dir, out), InvalidArgumentError)
  const only = join(root, 'only-new')
  await write(join(only, 'new.txt'), 'added\n')
  const none = join(root, 'none.diff')
  assert.equal(await writeReplaceDiff(tree, only, none), false)
  await assert.rejects(readFile(none))
})
void test('changes cover the spec, its attachments and missing sides', async () => {
  const run = join(root, 'run')
  await write(join(run, 'spec-v01.md'), 'one\n')
  await write(join(run, 'spec-v02.md'), 'two\n')
  await write(join(run, 'spec-v02-files', 'x.txt'), 'x\n')
  const out = join(root, 'changes.diff')
  assert.equal(await writeChanges(run, '01', '02', out), out)
  assert.equal(await readFile(out, 'utf8'), [
    '--- a/spec-v01.md', '+++ b/spec-v02.md', '@@ -1,1 +1,1 @@', '-one', '+two',
    '--- /dev/null', '+++ b/spec-v02-files/x.txt', '@@ -0,0 +1,1 @@', '+x'
  ].join('\n') + '\n')
  await assert.rejects(writeChanges(run, '1', '02', join(root, 'c1.diff')),
    InvalidArgumentError)
  await assert.rejects(writeChanges(run, '01', '03', join(root, 'c2.diff')),
    InvalidArgumentError)
})
void test('empty files added or removed and invalid UTF-8 show in the changes',
  async () => {
    const run = join(root, 'run-empty')
    await write(join(run, 'spec-v01.md'), 'same\n')
    await write(join(run, 'spec-v02.md'), 'same\n')
    await write(join(run, 'spec-v01-files', 'gone.txt'), '')
    await write(join(run, 'spec-v01-files', 'latin.txt'), Buffer.from([0x61, 0xe9, 0x0a]))
    await write(join(run, 'spec-v02-files', 'latin.txt'), Buffer.from([0x61, 0xe8, 0x0a]))
    await write(join(run, 'spec-v02-files', 'kept.txt'), '')
    const out = join(root, 'changes-empty.diff')
    await writeChanges(run, '01', '02', out)
    assert.equal(await readFile(out, 'utf8'), [
      '--- a/spec-v01-files/gone.txt', '+++ /dev/null',
      '--- /dev/null', '+++ b/spec-v02-files/kept.txt',
      'Binary files a/spec-v01-files/latin.txt and b/spec-v02-files/latin.txt differ'
    ].join('\n') + '\n')
  })
// Root reads any directory, so the denied permission cannot happen there.
// Each write of a string gives back half of it, as a full disk or a file size limit do.
void test('short writes still give complete diffs', async () => {
  const tree = join(root, 'short-tree')
  const dir = join(root, 'short-files')
  const run = join(root, 'short-run')
  const text = (tag: string): string =>
    Array.from({ length: 200 }, (_, index) => `${tag} line ${index}\n`).join('')
  await write(join(tree, 'a.txt'), text('old'))
  await write(join(dir, 'a.txt'), text('new'))
  await write(join(run, 'spec-v01.md'), text('old'))
  await write(join(run, 'spec-v02.md'), text('new'))
  const probe = await open(join(tree, 'a.txt'), 'r')
  const proto: Record<string, unknown> = Object.getPrototypeOf(probe)
  await probe.close()
  const full = proto.write as (this: FileHandle, ...args: unknown[]) => Promise<unknown>
  proto.write = async function (this: FileHandle, data: unknown, ...rest: unknown[]) {
    if (typeof data !== 'string') return await full.call(this, data, ...rest)
    const bytes = Buffer.from(data)
    const half = bytes.subarray(0, Math.ceil(bytes.length / 2))
    await full.call(this, half)
    return { bytesWritten: half.length, buffer: data }
  }
  try {
    const replaced = join(root, 'short-replace.diff')
    const changed = join(root, 'short-changes.diff')
    assert.equal(await writeReplaceDiff(tree, dir, replaced), true)
    assert.equal(await writeChanges(run, '01', '02', changed), changed)
    for (const out of [replaced, changed]) {
      assert.match(await readFile(out, 'utf8'), /\+new line 199\n$/)
    }
  } finally {
    proto.write = full
  }
})
void test('an unreadable directory fails the step instead of passing for absent',
  { skip: process.getuid?.() === 0 }, async () => {
    const tree = join(root, 'locked-tree')
    const dir = join(root, 'locked-files')
    await write(join(tree, 'sub', 'a.txt'), 'old\n')
    await write(join(dir, 'sub', 'a.txt'), 'new\n')
    await chmod(join(tree, 'sub'), 0o000)
    try {
      await assert.rejects(baseHashes(tree, dir), StepFailedError)
      await assert.rejects(guardedManifest(tree), StepFailedError)
    } finally {
      await chmod(join(tree, 'sub'), 0o755)
    }
  })
