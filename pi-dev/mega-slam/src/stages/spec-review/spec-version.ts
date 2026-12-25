// cspell:ignore скилла
import { createHash, randomUUID } from 'node:crypto'
import { readFile, rename, rm } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { pad2 } from '../../core/fs.ts'
import type { StageContext } from '../../core/stage.ts'
import { InvalidArgumentError } from '../../errors.ts'
import { isDirectory, isFile, pathExists } from '../../paths.ts'
import { writeChanges, writeReplaceDiff } from '../../spec-files.ts'
import { specPart } from './assignments.ts'
const VERSION_RE = /spec-v([0-9]{2})\.md$/
export async function sha256Of (path: string): Promise<string> {
  return createHash('sha256').update(await readFile(path)).digest('hex')
}
function version (specPath: string): string {
  const match = VERSION_RE.exec(specPath)
  if (match === null) throw new Error(`${specPath} is no spec-v<NN>.md`)
  return match[1]
}
// The only path a new version may take: the next number in the run directory, so the
// earlier versions stay as they were reviewed.
export function nextSpecPath (runDir: string, specPath: string): string {
  return join(runDir, `spec-v${pad2(Number(version(specPath)) + 1)}.md`)
}
// The diff of full replacements is computed by the regulation, as variant 05 says, so
// the reviewers see the file execution compares its own diff with. A diff already
// there stays only while it equals the one of the work tree, as execution checks:
// a repeat of the handler after a crash finds its own. The problem of an inconsistent
// set comes back, nothing is written then.
export async function replaceDiff (
  ctx: StageContext, specPath: string
): Promise<string | undefined> {
  const out = specPart(specPath, '-replace.diff')
  const labelled = specPart(specPath, '-replace')
  if (await pathExists(labelled)) return `${labelled} раскладки скилла вместо ${out}`
  const files = specPart(specPath, '-files')
  const present = await isFile(out)
  if (!await isDirectory(files)) return present ? `${out} без ${files}` : undefined
  const wtDir = ctx.state.worktree?.wtDir
  if (wtDir === undefined) throw new Error('the run has no work tree')
  const temp = `${out}.${randomUUID()}.tmp`
  try {
    const written = await writeReplaceDiff(wtDir, files, temp).catch((error) => {
      if (error instanceof InvalidArgumentError) return error
      throw error
    })
    if (written instanceof InvalidArgumentError) {
      return `${files} не годится для diff полных замен: ${written.message}`
    }
    if (!present) {
      if (written) {
        await rename(temp, out)
        await ctx.ledger.event(`этап 2: diff полных замен – ${out}`)
      }
      return undefined
    }
    const fresh = written ? await readFile(temp) : Buffer.alloc(0)
    if (fresh.equals(await readFile(out))) return undefined
    return `${out} не совпадает с полными заменами ${files} в ${wtDir}`
  } finally {
    await rm(temp, { force: true })
  }
}
// The changes for the repeated review and the recheck, built afresh for every answer,
// so a file left by an earlier answer of the same number never stands for this one.
// A set the diff cannot be built of comes back as a problem, nothing is written then.
export async function changesDiff (
  runDir: string, oldPath: string, newPath: string
): Promise<{ out: string } | { problem: string }> {
  const out = join(runDir, `spec-v${version(newPath)}-changes.diff`)
  await rm(out, { force: true })
  try {
    await writeChanges(runDir, version(oldPath), version(newPath), out)
  } catch (error) {
    if (!(error instanceof InvalidArgumentError)) throw error
    return { problem: `изменения ${basename(newPath)} не собрать: ${error.message}` }
  }
  return { out }
}
