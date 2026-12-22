// cspell:ignore bytewise
import { isUtf8 } from 'node:buffer'
import { createHash } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { createTwoFilesPatch, FILE_HEADERS_ONLY } from 'diff'
import { InvalidArgumentError } from './errors.ts'
import {
  compareBytes, isDirectory, isFile, isRealDirectory, pathStats, requireNewOutput,
  writeOutput
} from './paths.ts'
const VERSION_RE = /^[0-9]{2}$/
const FILE_PARTS = ['.md', '-replace.diff']
const DIR_PARTS = ['-files', '-edits']
async function requireRealDir (dir: string): Promise<void> {
  if (isAbsolute(dir) && await isRealDirectory(dir)) return
  throw new InvalidArgumentError(`not an absolute directory: ${dir}`)
}
async function walk (dir: string, rel: string, files: string[]): Promise<void> {
  const entries = await readdir(rel === '' ? dir : join(dir, rel),
    { withFileTypes: true })
  if (rel !== '' && entries.length === 0) {
    throw new InvalidArgumentError(`empty directory or bad name: ${join(dir, rel)}`)
  }
  for (const entry of entries) {
    const path = rel === '' ? entry.name : `${rel}/${entry.name}`
    if (entry.name.includes('\n')) {
      throw new InvalidArgumentError(`empty directory or bad name: ${join(dir, path)}`)
    }
    if (entry.isDirectory()) {
      await walk(dir, path, files)
    } else if (entry.isFile()) {
      files.push(path)
    } else {
      throw new InvalidArgumentError(`not a regular file: ${join(dir, path)}`)
    }
  }
}
// Paths of all files of an attachments or edits directory, sorted bytewise. The
// directory holds only regular files, with no empty directories and no newlines in
// names, as spec-files.sh demands.
async function listFiles (dir: string): Promise<string[]> {
  await requireRealDir(dir)
  const files: string[] = []
  await walk(dir, '', files)
  if (files.length === 0) throw new InvalidArgumentError(`no files in ${dir}`)
  return files.sort(compareBytes)
}
async function sha256 (path: string): Promise<string> {
  return createHash('sha256').update(await readFile(path)).digest('hex')
}
// A line of sha256sum: a backslash or a carriage return in the name is escaped and
// marks the line with a leading backslash.
function checksumLine (sum: string, rel: string): string {
  if (!rel.includes('\\') && !rel.includes('\r')) return `${sum}  ${rel}\n`
  return `\\${sum}  ${rel.replaceAll('\\', '\\\\').replaceAll('\r', '\\r')}\n`
}
// The sha256sum --check lines of every file of an attachments or edits directory.
export async function manifest (dir: string): Promise<string> {
  let text = ''
  for (const rel of await listFiles(dir)) {
    text += checksumLine(await sha256(join(dir, rel)), rel)
  }
  return text
}
async function requireRealParents (workTree: string, rel: string): Promise<void> {
  let path = workTree
  for (const part of rel.split('/').slice(0, -1)) {
    path = join(path, part)
    const info = await pathStats(path, false)
    if (info !== undefined && !info.isDirectory()) {
      throw new InvalidArgumentError(`not a real directory in work tree: ${path}`)
    }
  }
}
// For every attachment, the sha256sum line of the work tree file it replaces or
// "absent  <path>" for a new one; after the attachments are copied the result equals
// their manifest.
export async function baseHashes (workTree: string, dir: string): Promise<string> {
  await requireRealDir(workTree)
  let text = ''
  for (const rel of await listFiles(dir)) {
    await requireRealParents(workTree, rel)
    const target = join(workTree, rel)
    const info = await pathStats(target, false)
    if (info === undefined) {
      text += `absent  ${rel}\n`
    } else if (info.isFile()) {
      text += checksumLine(await sha256(target), rel)
    } else {
      throw new InvalidArgumentError(`not a regular file in work tree: ${target}`)
    }
  }
  return text
}
// Text the diff can show: no NUL byte and valid UTF-8, so no two different files decode
// to the same text.
function isText (data: Buffer): boolean {
  return !data.includes(0) && isUtf8(data)
}
// A unified diff with three lines of context and only the ---/+++ headers, the binary
// line of GNU diff or nothing for equal files; a missing side is /dev/null.
function fileDiff (
  oldLabel: string, newLabel: string, oldData?: Buffer, newData?: Buffer
): string {
  const before = oldData ?? Buffer.alloc(0)
  const after = newData ?? Buffer.alloc(0)
  const label = (data: Buffer | undefined, name: string): string =>
    data === undefined ? '/dev/null' : name
  const from = label(oldData, oldLabel)
  const to = label(newData, newLabel)
  if ((oldData === undefined) === (newData === undefined) && before.equals(after)) {
    return ''
  }
  if (!isText(before) || !isText(after)) return `Binary files ${from} and ${to} differ\n`
  if (before.length === 0 && after.length === 0) return `--- ${from}\n+++ ${to}\n`
  return createTwoFilesPatch(from, to, before.toString('utf8'), after.toString('utf8'),
    undefined, undefined, { context: 3, headerOptions: FILE_HEADERS_ONLY })
}
// Writes the diff of every attachment that fully replaces an existing work tree file,
// labelled a/<path> and b/<path>. Returns false and leaves no output when no
// attachment replaces a file.
export async function writeReplaceDiff (
  workTree: string, dir: string, out: string
): Promise<boolean> {
  await requireRealDir(workTree)
  await requireNewOutput(out)
  const files = await listFiles(dir)
  return await writeOutput(out, async (handle) => {
    let count = 0
    for (const rel of files) {
      const current = join(workTree, rel)
      if (!await isFile(current)) continue
      count++
      // writeFile, unlike write, repeats a short write until all the text is written.
      await handle.writeFile(fileDiff(`a/${rel}`, `b/${rel}`, await readFile(current),
        await readFile(join(dir, rel))))
    }
    return count > 0
  })
}
async function readIf (path: string, present: boolean): Promise<Buffer | undefined> {
  return present ? await readFile(path) : undefined
}
// One part of two spec versions: a file or a directory compared file by file, with
// /dev/null for a missing side, like diff -ruN.
async function partDiff (
  runDir: string, oldName: string, newName: string, isDir: boolean
): Promise<string> {
  const oldPath = join(runDir, oldName)
  const newPath = join(runDir, newName)
  if (!isDir) {
    return fileDiff(`a/${oldName}`, `b/${newName}`,
      await readIf(oldPath, await isFile(oldPath)),
      await readIf(newPath, await isFile(newPath)))
  }
  const oldFiles = await isDirectory(oldPath) ? await listFiles(oldPath) : []
  const newFiles = await isDirectory(newPath) ? await listFiles(newPath) : []
  let text = ''
  for (const rel of [...new Set([...oldFiles, ...newFiles])].sort(compareBytes)) {
    text += fileDiff(`a/${oldName}/${rel}`, `b/${newName}/${rel}`,
      await readIf(join(oldPath, rel), oldFiles.includes(rel)),
      await readIf(join(newPath, rel), newFiles.includes(rel)))
  }
  return text
}
// Writes the changes from spec-v<old> to spec-v<new> with their full replacement diffs,
// attachments and edits, and returns the output path.
export async function writeChanges (
  runDir: string, oldVersion: string, newVersion: string, out: string
): Promise<string> {
  await requireRealDir(runDir)
  if (!VERSION_RE.test(oldVersion) || !VERSION_RE.test(newVersion)) {
    throw new InvalidArgumentError('versions must be two-digit numbers')
  }
  if (!await isFile(join(runDir, `spec-v${oldVersion}.md`)) ||
    !await isFile(join(runDir, `spec-v${newVersion}.md`))) {
    throw new InvalidArgumentError(`missing spec version in ${runDir}`)
  }
  await requireNewOutput(out)
  await writeOutput(out, async (handle) => {
    for (const part of [...FILE_PARTS, ...DIR_PARTS]) {
      await handle.writeFile(await partDiff(runDir, `spec-v${oldVersion}${part}`,
        `spec-v${newVersion}${part}`, DIR_PARTS.includes(part)))
    }
    return true
  })
  return out
}
