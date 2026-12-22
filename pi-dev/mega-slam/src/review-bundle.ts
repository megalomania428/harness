// cspell:ignore textconv
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { InvalidArgumentError, StepFailedError } from './errors.ts'
import {
  HASH_RE, ISOLATED_CONFIG, cleanEnv, gitChecked, gitText, runGit, trimOutput,
  type GitOptions
} from './git.ts'
import { requireAbsoluteDir, requireNewOutput, writeOutput } from './paths.ts'
export interface ReviewBundleOptions {
  workTree: string
  // Full hashes of the trees to compare, as snapshotTree returns them.
  from: string
  to: string
  // A new absolute file; an existing one is never overwritten.
  out: string
}
const DIFF = ['-c', 'core.attributesFile=/dev/null', 'diff', '--no-color',
  '--no-ext-diff', '--no-textconv', '--ignore-submodules=none']
// Writes a path C-quoted, as git reads objects/info/alternates, so quotes, backslashes
// and control bytes in it survive.
function quoteAlternate (path: Buffer): Buffer {
  const bytes: number[] = [0x22]
  for (const byte of path) {
    if (byte === 0x22 || byte === 0x5c) {
      bytes.push(0x5c, byte)
    } else if (byte < 0x20 || byte === 0x7f) {
      bytes.push(...Buffer.from('\\' + byte.toString(8).padStart(3, '0')))
    } else {
      bytes.push(byte)
    }
  }
  bytes.push(0x22, 0x0a)
  return Buffer.from(bytes)
}
async function requireTrees (
  hashes: readonly string[], options: GitOptions, message: (hash: string) => string
): Promise<void> {
  for (const hash of hashes) {
    const run = await runGit(['cat-file', '-e', `${hash}^{tree}`], options)
    if (run.code !== 0) throw new InvalidArgumentError(message(hash))
  }
}
// Diffs the trees in a temporary bare repository that borrows the objects of the work
// tree and has no configuration or attributes of the user, the system or the project.
async function writeDiff (
  options: ReviewBundleOptions, tmp: string, fd: number
): Promise<void> {
  const source = { cwd: options.workTree, env: cleanEnv() }
  const common = trimOutput((await gitChecked(
    ['rev-parse', '--path-format=absolute', '--git-common-dir'], source)).stdout)
  const format = await gitText(['rev-parse', '--show-object-format'], source)
  const isolated = { cwd: tmp, env: cleanEnv(ISOLATED_CONFIG) }
  await gitText(['init', '-q', '--bare', '--template=', '--initial-branch=master',
    `--object-format=${format}`, tmp], isolated)
  await writeFile(join(tmp, 'objects', 'info', 'alternates'),
    quoteAlternate(Buffer.concat([common, Buffer.from('/objects')])))
  await mkdir(join(tmp, 'info'), { recursive: true })
  await writeFile(join(tmp, 'info', 'attributes'), '')
  await requireTrees([options.from, options.to], isolated,
    () => 'cannot read trees through C-quoted alternates')
  for (const mode of ['--stat', '-U10']) {
    const run = await runGit([...DIFF, mode, options.from, options.to],
      { ...isolated, stdout: fd })
    if (run.code !== 0) {
      throw new StepFailedError(`isolated git diff failed: ${run.stderr.trim()}`)
    }
  }
}
// Writes the review bundle of two trees, as review-bundle.sh does: git diff --stat and
// then git diff -U10 between them, and returns the output path. A failed call removes
// the output it created.
export async function writeReviewBundle (options: ReviewBundleOptions): Promise<string> {
  const { workTree, from, to, out } = options
  await requireAbsoluteDir(workTree)
  for (const hash of [from, to]) {
    if (!HASH_RE.test(hash)) throw new InvalidArgumentError(`not a full hash: ${hash}`)
  }
  await requireTrees([from, to], { cwd: workTree, env: cleanEnv() },
    (hash) => `not a tree: ${hash}`)
  await requireNewOutput(out)
  await writeOutput(out, async (handle) => {
    const tmp = await mkdtemp(join(tmpdir(), 'mega-slam-bundle-'))
    try {
      await writeDiff(options, tmp, handle.fd)
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
    return true
  })
  return out
}
