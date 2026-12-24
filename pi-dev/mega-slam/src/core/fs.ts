import { randomUUID } from 'node:crypto'
import { appendFile, open, readFile, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
// A reader sees the old or the new content and never a part of it: the text goes to a
// temporary file of the same directory, reaches the disk and replaces the target by a
// rename, so a crash in the middle leaves the previous state intact.
export async function writeFileAtomic (
  path: string, text: string | Uint8Array
): Promise<void> {
  const temp = join(dirname(path), `.mega-slam-${randomUUID()}.tmp`)
  try {
    const handle = await open(temp, 'wx')
    try {
      await handle.writeFile(text, 'utf8')
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(temp, path)
  } catch (error) {
    await rm(temp, { force: true })
    throw error
  }
}
export async function readJson (path: string): Promise<unknown> {
  return JSON.parse(await readFile(path, 'utf8'))
}
// The files of the run that only grow: O_APPEND keeps short appends whole.
export async function appendText (path: string, text: string): Promise<void> {
  await appendFile(path, text, 'utf8')
}
function missing (error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT'
}
// Reads the file an amendment goes to. A file gone since its offset was taken is an
// error, not an empty file to put the amendment alone in.
export async function readContract (
  path: string, offset: number | undefined
): Promise<Buffer> {
  try {
    return await readFile(path)
  } catch (error) {
    if (!missing(error) || (offset ?? 0) > 0) throw error
    return Buffer.alloc(0)
  }
}
export function pad2 (value: number): string {
  return String(value).padStart(2, '0')
}
