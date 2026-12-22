// cspell:ignore wtr4sdd
import { mkdir } from 'node:fs/promises'
import { DirtyWorkTreeError, InvalidArgumentError, StepFailedError } from './errors.ts'
import {
  gitText, isMainWorkTree, requireWorkTreeRoot, runGit, trimOutput
} from './git.ts'
import { lockDir } from './lock.ts'
import { envDefault, pathExists, requireAbsoluteDir } from './paths.ts'
export const DEFAULT_WORKTREE_ROOT = '/workspace/jobs/wtr4sdd'
const SYLLABLE_RE = /^[a-z0-9]+$/
export interface WorktreeOptions {
  // The root of the main work tree; the worktree starts from its HEAD.
  mainDir: string
  repoSyllable: string
  taskSyllable: string
  // Creates the worktree even when the main work tree has uncommitted changes, which
  // stay out of it.
  allowDirty?: boolean
  // The parent of worktrees: WT_ROOT or /workspace/jobs/wtr4sdd by default.
  root?: string
}
export interface Worktree {
  branch: string
  wtDir: string
  head: string
  // Lines of git status --porcelain left out of the worktree, empty for a clean tree.
  dirty: string[]
}
// Creates the branch <branch>-<task> and the worktree <root>/<repo>-<flat>-<task> from
// HEAD of the main work tree like worktree.sh, flat being the branch without - and /;
// a taken name adds -2, -3 to both.
export async function createWorktree (options: WorktreeOptions): Promise<Worktree> {
  const main = options.mainDir
  const task = options.taskSyllable
  await requireAbsoluteDir(main)
  for (const syllable of [options.repoSyllable, task]) {
    if (!SYLLABLE_RE.test(syllable)) {
      throw new InvalidArgumentError(`bad syllable: ${syllable}`)
    }
  }
  await requireWorkTreeRoot(main)
  if (!await isMainWorkTree(main)) {
    throw new InvalidArgumentError(`not the main work tree: ${main}`)
  }
  const symbolic = await runGit(['symbolic-ref', '--quiet', '--short', 'HEAD'],
    { cwd: main })
  if (symbolic.code !== 0) throw new InvalidArgumentError(`detached HEAD: ${main}`)
  const branch = trimOutput(symbolic.stdout).toString('utf8')
  const state = await gitText(['status', '--porcelain'], { cwd: main })
  const dirty = state === '' ? [] : state.split('\n')
  if (dirty.length > 0 && options.allowDirty !== true) {
    throw new DirtyWorkTreeError(`main work tree is not clean: ${main}`)
  }
  const head = await gitText(['rev-parse', '--verify', 'HEAD^{commit}'], { cwd: main })
  const flat = branch.replace(/[-/]/g, '')
  const root = options.root ?? envDefault('WT_ROOT', DEFAULT_WORKTREE_ROOT)
  try {
    await mkdir(root, { recursive: true })
  } catch (error) {
    throw new StepFailedError(`cannot create ${root}`, { cause: error })
  }
  const lock = await lockDir(root)
  try {
    for (let i = 1; i <= 99; i++) {
      const suffix = i > 1 ? '-' + String(i) : ''
      const name = `${branch}-${task}${suffix}`
      const wtDir = `${root}/${options.repoSyllable}-${flat}-${task}${suffix}`
      const ref = await runGit(['show-ref', '--verify', '--quiet', `refs/heads/${name}`],
        { cwd: main })
      if (ref.code === 0 || await pathExists(wtDir)) continue
      await gitText(['worktree', 'add', '--quiet', '-b', name, wtDir, head],
        { cwd: main })
      return { branch: name, wtDir, head, dirty }
    }
  } finally {
    await lock.close()
  }
  throw new StepFailedError(`no free branch and worktree name for ${branch}-${task}`)
}
