import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { StepFailedError } from './errors.ts'
import {
  HASH_RE, ISOLATED_CONFIG, cleanEnv, gitText, requireWorkTreeRoot
} from './git.ts'
import { requireAbsoluteDir } from './paths.ts'
// Git reads the default ignore and attributes files of the user even without a global
// configuration; the ignore files of the repository still apply.
const NO_USER_FILES = ['-c', 'core.excludesFile=/dev/null',
  '-c', 'core.attributesFile=/dev/null']
// Returns the tree hash of a work tree root with modified, deleted and untracked files
// and without ignored ones. A temporary index in the git directory leaves the index,
// HEAD and refs alone.
export async function snapshotTree (workTree: string): Promise<string> {
  await requireAbsoluteDir(workTree)
  await requireWorkTreeRoot(workTree, cleanEnv(ISOLATED_CONFIG))
  // The git directory never enters the tree, unlike a TMPDIR inside the work tree.
  const gitDir = await gitText(['rev-parse', '--absolute-git-dir'],
    { cwd: workTree, env: cleanEnv(ISOLATED_CONFIG) })
  const tmp = await mkdtemp(join(gitDir, 'mega-slam-snapshot-'))
  try {
    const env = cleanEnv({ ...ISOLATED_CONFIG, GIT_INDEX_FILE: join(tmp, 'index') })
    const options = { cwd: workTree, env }
    await gitText([...NO_USER_FILES, 'read-tree', 'HEAD'], options)
    await gitText([...NO_USER_FILES, 'add', '-A'], options)
    const hash = await gitText([...NO_USER_FILES, 'write-tree'], options)
    if (!HASH_RE.test(hash)) throw new StepFailedError(`bad tree hash: ${hash}`)
    return hash
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
}
