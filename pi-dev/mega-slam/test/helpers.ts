// cspell:ignore NOSYSTEM
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
// Fixtures use git without the configuration of the user and the system and with a
// fixed identity, so signing or hooks of the host cannot break them.
process.env.GIT_CONFIG_GLOBAL = '/dev/null'
process.env.GIT_CONFIG_NOSYSTEM = '1'
process.env.GIT_AUTHOR_NAME = 'Test'
process.env.GIT_AUTHOR_EMAIL = 'test@example.com'
process.env.GIT_COMMITTER_NAME = 'Test'
process.env.GIT_COMMITTER_EMAIL = 'test@example.com'
export async function tempDir (): Promise<string> {
  return await realpath(await mkdtemp(join(tmpdir(), 'mega-slam-test-')))
}
export function git (cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).replace(/\n+$/, '')
}
export async function write (path: string, text: string | Buffer): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, text)
}
// A repository on branch master with one commit of the files.
export async function initRepo (
  dir: string, files: Record<string, string> = { 'README.md': 'readme\n' }
): Promise<string> {
  await mkdir(dir, { recursive: true })
  git(dir, 'init', '-q', '-b', 'master')
  for (const [name, text] of Object.entries(files)) await write(join(dir, name), text)
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'initial')
  return dir
}
// Runs the body with environment variables set and restores them afterwards.
export async function withEnv (
  vars: Record<string, string>, body: () => Promise<void>
): Promise<void> {
  const saved = Object.keys(vars).map((name): [string, string | undefined] =>
    [name, process.env[name]])
  Object.assign(process.env, vars)
  try {
    await body()
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) {
        Reflect.deleteProperty(process.env, name)
      } else {
        process.env[name] = value
      }
    }
  }
}
