// cspell:ignore toplevel
import { mkdir, readdir } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { InvalidArgumentError, StepFailedError } from './errors.ts'
import { gitText, isMainWorkTree } from './git.ts'
import { lockDir } from './lock.ts'
import { envDefault, isDirectory } from './paths.ts'
export const DEFAULT_SPECS_REPO = '/workspace/vscode/raven/man4llm'
const NAME_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/
const LAST_NUMBER = 99
export interface RunDirOptions {
  // Any directory of the main work tree of the project.
  mainDir: string
  // The specs repository: SPECS_REPO or /workspace/vscode/raven/man4llm by default.
  specsRepo?: string
  slug: string
  topic?: string
  // The day of the run is the local date of this moment, now by default.
  now?: Date
}
function localDay (now: Date): string {
  const month = String(now.getMonth() + 1).padStart(2, '0')
  const day = String(now.getDate()).padStart(2, '0')
  return `${String(now.getFullYear())}${month}${day}`
}
// The largest number of a run directory of the day, 0 without any; like the glob of
// run-dir.sh, it takes directories and links to them named <day>-<two digits>-*.
async function lastNumber (parent: string, day: string): Promise<number> {
  let names: string[]
  try {
    names = await readdir(parent)
  } catch (error) {
    throw new StepFailedError(`cannot read ${parent}`, { cause: error })
  }
  const runRe = new RegExp(`^${day}-([0-9]{2})-`)
  let last = 0
  for (const name of names) {
    const match = runRe.exec(name)
    if (match === null || !await isDirectory(join(parent, name))) continue
    last = Math.max(last, Number(match[1]))
  }
  return last
}
// Creates the next free run directory of the day and returns its path relative to the
// specs repository: <owner>/<repo>/[<topic>/]<day>-<NN>-<slug>, numbered under the
// flock of the parent.
export async function createRunDir (options: RunDirOptions): Promise<string> {
  const topic = options.topic ?? ''
  if (!NAME_RE.test(options.slug)) {
    throw new InvalidArgumentError(`bad short name: ${options.slug}`)
  }
  if (topic !== '' && !NAME_RE.test(topic)) {
    throw new InvalidArgumentError(`bad topic: ${topic}`)
  }
  const top = await gitText(['rev-parse', '--show-toplevel'], { cwd: options.mainDir })
  if (!await isMainWorkTree(options.mainDir)) {
    throw new InvalidArgumentError(`not the main work tree: ${options.mainDir}`)
  }
  let parent = `${basename(dirname(top))}/${basename(top)}`
  if (topic !== '') parent = `${parent}/${topic}`
  const specsRepo = options.specsRepo ?? envDefault('SPECS_REPO', DEFAULT_SPECS_REPO)
  const day = localDay(options.now ?? new Date())
  try {
    await mkdir(join(specsRepo, parent), { recursive: true })
  } catch (error) {
    throw new StepFailedError(`cannot create ${parent} in ${specsRepo}`, { cause: error })
  }
  const lock = await lockDir(join(specsRepo, parent))
  try {
    const number = await lastNumber(join(specsRepo, parent), day) + 1
    if (number > LAST_NUMBER) {
      throw new StepFailedError(`no free run number of ${day} in ${parent}`)
    }
    const runRel = `${parent}/${day}-${String(number).padStart(2, '0')}-${options.slug}`
    try {
      await mkdir(join(specsRepo, runRel))
    } catch (error) {
      throw new StepFailedError(`cannot create ${runRel} in ${specsRepo}`,
        { cause: error })
    }
    return runRel
  } finally {
    await lock.close()
  }
}
