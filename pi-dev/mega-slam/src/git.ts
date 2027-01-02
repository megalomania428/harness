// cspell:ignore toplevel NOSYSTEM pathspecs
import { spawn } from 'node:child_process'
import { realpath } from 'node:fs/promises'
import { InvalidArgumentError, StepFailedError } from './errors.ts'
import { isDirectory } from './paths.ts'
export const HASH_RE = /^([0-9a-f]{40}|[0-9a-f]{64})$/
// Hides the configuration of the user and the system from git, as review-bundle.sh does.
export const ISOLATED_CONFIG: Readonly<Record<string, string>> = {
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_ATTR_NOSYSTEM: '1'
}
export interface GitOptions {
  cwd: string
  env?: NodeJS.ProcessEnv
  // A file descriptor that receives stdout instead of the returned buffer.
  stdout?: number
}
export interface GitRun {
  code: number
  stdout: Buffer
  stderr: string
}
// Runs git with an argument array and no shell; an exit code is a result, not an error.
export async function runGit (
  args: readonly string[], options: GitOptions
): Promise<GitRun> {
  return await new Promise((resolve, reject) => {
    const child = spawn('git', args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ['ignore', options.stdout ?? 'pipe', 'pipe']
    })
    const out: Buffer[] = []
    const err: Buffer[] = []
    child.stdout?.on('data', (chunk: Buffer) => { out.push(chunk) })
    child.stderr?.on('data', (chunk: Buffer) => { err.push(chunk) })
    child.on('error', (error) => {
      reject(new StepFailedError(`cannot run git ${args.join(' ')}: ${error.message}`,
        { cause: error }))
    })
    child.on('close', (code, signal) => {
      const killed = signal === null ? '' : `killed by ${signal}`
      resolve({
        code: code ?? 128,
        stdout: Buffer.concat(out),
        stderr: Buffer.concat(err).toString('utf8') + killed
      })
    })
  })
}
// Drops all final newlines, as command substitution does.
export function trimOutput (output: Buffer): Buffer {
  let end = output.length
  while (end > 0 && output[end - 1] === 0x0a) end--
  return output.subarray(0, end)
}
// Runs git and fails the step on any exit code but zero.
export async function gitChecked (
  args: readonly string[], options: GitOptions
): Promise<GitRun> {
  const run = await runGit(args, options)
  if (run.code === 0) return run
  throw new StepFailedError(
    `git ${args.join(' ')} failed with code ${String(run.code)}: ${run.stderr.trim()}`)
}
export async function gitText (
  args: readonly string[], options: GitOptions
): Promise<string> {
  return trimOutput((await gitChecked(args, options)).stdout).toString('utf8')
}
// Stages the pathspecs, or everything without them. Newer git, such as 2.55, skips in
// add -A a moved submodule that .gitmodules ignores. Only submodules on disk get -f: a
// sparse checkout also leaves other paths differing.
export async function addAll (
  options: GitOptions, config: readonly string[] = [], paths: readonly string[] = []
): Promise<void> {
  await gitText([...config, 'add', '-A', '--', ...paths], options)
  const skipped = await gitChecked([...config, 'diff-files',
    '--ignore-submodules=dirty', '--raw', '-z', '--', ...paths], options)
  // Records are pairs of metadata and path; mode 160000 on both sides is a submodule.
  const fields = skipped.stdout.toString('utf8').split('\0')
  const names = fields.filter((_, at) =>
    at % 2 === 1 && fields[at - 1].startsWith(':160000 160000 '))
  if (names.length === 0) return
  await gitText([...config, '--literal-pathspecs', 'add', '-f', '--', ...names], options)
}
// Copies the environment without inherited GIT_* variables, which would point git at
// another repository, index or configuration, and adds the given variables.
export function cleanEnv (
  extra: Readonly<Record<string, string>> = {}
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [name, value] of Object.entries(process.env)) {
    if (!name.startsWith('GIT_')) env[name] = value
  }
  return { ...env, ...extra }
}
// Accepts only the top directory of a work tree, main or linked, as the scripts do;
// env is the environment of the git calls that follow, so both see the same repository.
export async function requireWorkTreeRoot (
  dir: string, env?: NodeJS.ProcessEnv
): Promise<void> {
  const run = await isDirectory(dir)
    ? await runGit(['rev-parse', '--show-toplevel'], { cwd: dir, env })
    : undefined
  if (run?.code !== 0) throw new InvalidArgumentError(`not a git work tree: ${dir}`)
  if (trimOutput(run.stdout).toString('utf8') !== await realpath(dir)) {
    throw new InvalidArgumentError(`not a work tree root: ${dir}`)
  }
}
// A linked worktree has its own git dir under the common one of the main work tree.
export async function isMainWorkTree (dir: string): Promise<boolean> {
  const gitDir = await gitText(
    ['rev-parse', '--path-format=absolute', '--git-dir'], { cwd: dir })
  const common = await gitText(
    ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: dir })
  return gitDir !== '' && gitDir === common
}
