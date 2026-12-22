import { spawn } from 'node:child_process'
import { open, type FileHandle } from 'node:fs/promises'
import { StepFailedError } from './errors.ts'
// Takes the flock of a directory, the one that worktree.sh takes on the worktree root.
// The lock lasts until the returned handle is closed, so on the worktree root it also
// excludes worktree.sh.
export async function lockDir (dir: string): Promise<FileHandle> {
  const handle = await open(dir, 'r')
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn('flock', ['--exclusive', '3'],
        { stdio: ['ignore', 'ignore', 'pipe', handle.fd] })
      const err: Buffer[] = []
      child.stderr?.on('data', (chunk: Buffer) => { err.push(chunk) })
      child.on('error', (error) => {
        reject(new StepFailedError(`cannot run flock: ${error.message}`,
          { cause: error }))
      })
      child.on('close', (code) => {
        if (code === 0) {
          resolve()
          return
        }
        const message = Buffer.concat(err).toString('utf8').trim()
        reject(new StepFailedError(`flock failed on ${dir}: ${message}`))
      })
    })
  } catch (error) {
    await handle.close()
    throw error
  }
  return handle
}
