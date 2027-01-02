// cspell:ignore NOSYSTEM pathspecs
import { execFileSync } from 'node:child_process'
import fsp, { appendFile, mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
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
// Commits a submodule with ignore=all, set in .gitmodules or in the config of the
// repository.
export async function addSubmodule (
  workTree: string, where: 'gitmodules' | 'config' = 'gitmodules', path = 'sub'
): Promise<void> {
  await initRepo(join(workTree, path), { 'inside.txt': 'one\n' })
  const ignore = where === 'gitmodules' ? '\tignore = all\n' : ''
  await appendFile(join(workTree, '.gitmodules'),
    `[submodule "${path}"]\n\tpath = ${path}\n\turl = ./${path}\n${ignore}`)
  git(workTree, '--literal-pathspecs', 'add', '.gitmodules', path)
  git(workTree, 'commit', '-q', '-m', 'add a submodule')
  if (where === 'config') git(workTree, 'config', `submodule.${path}.ignore`, 'all')
}
export async function moveSubmodule (workTree: string, path = 'sub'): Promise<void> {
  const sub = join(workTree, path)
  await write(join(sub, 'inside.txt'), 'two\n')
  git(sub, 'commit', '-q', '-a', '-m', 'move')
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
type Call = (...args: unknown[]) => Promise<void>
// The modules of the run see the replacement through their named imports; the result
// puts the original back.
function patchFs (
  name: 'rename' | 'appendFile', wrap: (original: Call) => Call
): () => void {
  const original = fsp[name] as Call
  Object.assign(fsp, { [name]: wrap(original) })
  syncBuiltinESMExports()
  return () => {
    Object.assign(fsp, { [name]: original })
    syncBuiltinESMExports()
  }
}
// Holds the first call of a function of node:fs/promises that matches until open, as a
// slow disk.
export function holdFs (
  name: 'rename' | 'appendFile', match: (args: string[]) => boolean
): { held: () => boolean, open: () => void, restore: () => void } {
  let open = (): void => undefined
  const gate = new Promise<void>((resolve) => { open = () => { resolve() } })
  let held = false
  const restore = patchFs(name, (original) => async (...args) => {
    if (!held && match(args.map((arg) => String(arg)))) {
      held = true
      await gate
    }
    await original(...args)
  })
  return { held: () => held, open, restore }
}
// Refuses the calls that match, as a full disk, until the result is called.
export function failFs (
  name: 'rename' | 'appendFile', match: (args: string[]) => boolean
): () => void {
  return patchFs(name, (original) => async (...args) => {
    if (match(args.map((arg) => String(arg)))) throw new Error('диск отказал')
    await original(...args)
  })
}
