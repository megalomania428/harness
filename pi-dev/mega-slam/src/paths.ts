// cspell:ignore noclobber ENOTDIR ELOOP
import type { Stats } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { link, lstat, open, rm, stat, type FileHandle } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { InvalidArgumentError, StepFailedError } from './errors.ts'
// Codes that mean there is no such path: a missing entry, a file in the middle of the
// path and a loop of symbolic links.
const MISSING = new Set(['ENOENT', 'ENOTDIR', 'ELOOP'])
// Stats of a path or undefined when there is none; follow chooses stat, as the -d and
// -f tests of bash, or lstat, as -L. Any other failure, such as a denied permission,
// fails the step.
export async function pathStats (
  path: string, follow: boolean
): Promise<Stats | undefined> {
  try {
    return follow ? await stat(path) : await lstat(path)
  } catch (error) {
    if (MISSING.has((error as NodeJS.ErrnoException).code ?? '')) return undefined
    throw new StepFailedError(`cannot stat ${path}`, { cause: error })
  }
}
export async function isDirectory (path: string): Promise<boolean> {
  return (await pathStats(path, true))?.isDirectory() === true
}
export async function isFile (path: string): Promise<boolean> {
  return (await pathStats(path, true))?.isFile() === true
}
// A directory that is not a symbolic link.
export async function isRealDirectory (path: string): Promise<boolean> {
  return (await pathStats(path, false))?.isDirectory() === true
}
// Dangling symbolic links exist too.
export async function pathExists (path: string): Promise<boolean> {
  return await pathStats(path, false) !== undefined
}
export async function requireAbsoluteDir (path: string): Promise<void> {
  if (isAbsolute(path) && await isDirectory(path)) return
  throw new InvalidArgumentError(`not an absolute directory: ${path}`)
}
export async function requireNewOutput (out: string): Promise<void> {
  if (isAbsolute(out) && !await pathExists(out) && await isDirectory(dirname(out))) return
  throw new InvalidArgumentError(`output must be a new absolute path: ${out}`)
}
// Write fills a temporary file next to the output, linked in place only when write
// returns true, so the output appears whole or not at all and replaces nothing.
// Returns what write returned.
export async function writeOutput (out: string,
  write: (handle: FileHandle) => Promise<boolean>): Promise<boolean> {
  const temp = join(dirname(out), `.mega-slam-${randomUUID()}.tmp`)
  let handle: FileHandle
  try {
    handle = await open(temp, 'wx')
  } catch (error) {
    throw new StepFailedError(`cannot create output: ${out}`, { cause: error })
  }
  try {
    let keep: boolean
    try {
      keep = await write(handle)
    } catch (error) {
      try {
        await handle.close()
      } catch {
        // The error of write explains the failure better than the one of close.
      }
      throw error
    }
    try {
      await handle.close()
    } catch (error) {
      throw new StepFailedError(`cannot close output: ${out}`, { cause: error })
    }
    if (keep) {
      try {
        await link(temp, out)
      } catch (error) {
        throw new StepFailedError(`cannot create output: ${out}`, { cause: error })
      }
    }
    return keep
  } finally {
    try {
      await rm(temp, { force: true })
    } catch {
      // A temporary file that cannot be removed stays; the output decides the result.
    }
  }
}
// Byte order of UTF-8, as LC_ALL=C sort uses.
export function compareBytes (a: string, b: string): number {
  return Buffer.compare(Buffer.from(a), Buffer.from(b))
}
// Drops one trailing slash, as ${path%/} does.
export function stripSlash (path: string): string {
  return path.endsWith('/') ? path.slice(0, -1) : path
}
// An empty variable counts as unset, as ${NAME:-fallback} does.
export function envDefault (name: string, fallback: string): string {
  const value = process.env[name]
  return value === undefined || value === '' ? fallback : value
}
