import { isAbsolute } from 'node:path'
import { InvalidArgumentError, StepFailedError } from './errors.ts'
import { addAll, gitText, requireWorkTreeRoot, runGit } from './git.ts'
import { envDefault, isRealDirectory, requireAbsoluteDir, stripSlash } from './paths.ts'
import { DEFAULT_SPECS_REPO } from './run-dir.ts'
const RUN_PATH_RE = /^([^/]+\/){2}([^/]+\/)?[0-9]{8}-[0-9]{2}-[a-z0-9-]+$/
// Components that would lead the path out of its place in the specs repository.
const DOT_PARTS = new Set(['.', '..'])
export interface CommitRunDirOptions {
  // The specs repository: SPECS_REPO or /workspace/vscode/agent/man4llm by default.
  specsRepo?: string
}
function pathspec (paths: readonly string[]): string[] {
  return paths.length > 0 ? ['--', ...paths] : []
}
async function hasStagedChanges (
  cwd: string, paths: readonly string[]
): Promise<boolean> {
  const run = await runGit(['diff', '--cached', '--quiet', '--ignore-submodules=none',
    ...pathspec(paths)], { cwd })
  if (run.code === 0 || run.code === 1) return run.code === 1
  throw new StepFailedError(`git diff --cached failed in ${cwd}: ${run.stderr.trim()}`)
}
// Commits the staged changes of the paths, or of the whole index without paths, never
// signing and with the author of the git configuration; returns the new HEAD.
async function commit (
  cwd: string, message: string, paths: readonly string[]
): Promise<string> {
  await gitText(['commit', '--quiet', '--no-gpg-sign', '-m', message, '--', ...paths],
    { cwd })
  return await gitText(['rev-parse', 'HEAD'], { cwd })
}
// Commits only the run directory to the specs repository with the message
// "add <run> spec" for its first commit and "update <run> spec" later. Returns the
// commit, or undefined when the run directory has nothing to commit.
export async function commitRunDir (
  runDir: string, options: CommitRunDirOptions = {}
): Promise<string | undefined> {
  const specs = options.specsRepo ?? envDefault('SPECS_REPO', DEFAULT_SPECS_REPO)
  const run = stripSlash(runDir)
  await requireWorkTreeRoot(specs)
  if (!run.startsWith(`${specs}/`) || !await isRealDirectory(run)) {
    throw new InvalidArgumentError(`not a run directory in ${specs}: ${run}`)
  }
  const rel = run.slice(specs.length + 1)
  if (!RUN_PATH_RE.test(rel) || rel.split('/').some((part) => DOT_PARTS.has(part))) {
    throw new InvalidArgumentError(`not a run directory path: ${rel}`)
  }
  await gitText(['add', '--', rel], { cwd: specs })
  if (!await hasStagedChanges(specs, [rel])) return undefined
  // On a branch without commits git log fails: the run has no earlier commit there.
  const born = await runGit(['rev-parse', '--verify', '--quiet', 'HEAD'], { cwd: specs })
  const earlier = born.code === 0
    ? await gitText(['log', '-1', '--format=%H', '--', rel], { cwd: specs })
    : ''
  return await commit(specs, `${earlier === '' ? 'add' : 'update'} ${rel} spec`, [rel])
}
// Makes the final project commit with a single-line message: all changes without
// paths, otherwise only the given paths, so changes staged elsewhere stay out.
// Nothing to commit fails the step.
export async function commitProject (
  workTree: string, message: string, paths: readonly string[] = []
): Promise<string> {
  if (message.trim() === '' || message.includes('\n') || message.includes('\r')) {
    throw new InvalidArgumentError('message must be a single non-empty line')
  }
  await requireAbsoluteDir(workTree)
  await requireWorkTreeRoot(workTree)
  for (const path of paths) {
    if (path === '' || isAbsolute(path)) {
      throw new InvalidArgumentError(`paths must be relative to the work tree: ${path}`)
    }
  }
  // Paths are taken as they are: [id].tsx is not a pattern that also matches i.tsx.
  const literal = paths.map((path) => `:(literal)${path}`)
  await addAll({ cwd: workTree }, [], literal)
  if (!await hasStagedChanges(workTree, literal)) {
    throw new StepFailedError('nothing to commit')
  }
  return await commit(workTree, message, literal)
}
