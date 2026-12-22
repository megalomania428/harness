import { readFile, readdir } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { InvalidArgumentError } from './errors.ts'
import { compareBytes, envDefault, isDirectory, isFile, stripSlash } from './paths.ts'
import { DEFAULT_SPECS_REPO } from './run-dir.ts'
export interface PrecedentMatch {
  file: string
  line: number
  text: string
}
export interface PrecedentRun {
  // The run directory relative to the specs repository.
  runRel: string
  // The day and the number of the run from its name, like 20261221 and 01.
  date: string
  number: string
  // The run belongs to the project of the search.
  own: boolean
  // Lines of task.md and then decisions.md with a keyword, empty without keywords.
  matches: PrecedentMatch[]
}
export interface PrecedentOptions {
  // The project as owner/repo, like raven/harness.
  project: string
  // A run relative to the specs repository left out with everything under it; - or
  // nothing leaves out no run.
  exclude?: string
  keywords?: readonly string[]
  // The specs repository: SPECS_REPO or /workspace/vscode/raven/man4llm by default.
  specsRepo?: string
}
const RUN_RE = /^([0-9]{8})-([0-9]{2})-/
const FILES = ['task.md', 'decisions.md']
// Directories with a regular task.md or decisions.md; like find without -L, links are
// neither followed nor taken, and .git of the repository is skipped.
async function findDirs (specs: string, rel: string, found: string[]): Promise<void> {
  const entries = await readdir(rel === '' ? specs : join(specs, rel),
    { withFileTypes: true })
  if (entries.some((entry) => entry.isFile() && FILES.includes(entry.name))) {
    found.push(rel)
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || (rel === '' && entry.name === '.git')) continue
    await findDirs(specs, rel === '' ? entry.name : `${rel}/${entry.name}`, found)
  }
}
function compareRuns (a: PrecedentRun, b: PrecedentRun): number {
  const key = compareBytes(b.date + b.number, a.date + a.number)
  return key !== 0 ? key : compareBytes(a.runRel, b.runRel)
}
// Lines with any keyword regardless of case, Cyrillic included, numbered from 1.
async function matchLines (
  dir: string, file: string, keywords: readonly string[]
): Promise<PrecedentMatch[]> {
  const path = join(dir, file)
  if (!await isFile(path)) return []
  const matches: PrecedentMatch[] = []
  const lines = (await readFile(path, 'utf8')).split('\n')
  for (const [index, text] of lines.entries()) {
    const lower = text.toLowerCase()
    if (keywords.some((keyword) => lower.includes(keyword))) {
      matches.push({ file, line: index + 1, text })
    }
  }
  return matches
}
// Past runs of the specs repository newest first, as precedents.sh lists them: by day
// and number, then by path. Runs nested in other runs and the excluded run are left
// out. With keywords only runs with matching lines remain.
export async function findPrecedents (
  options: PrecedentOptions
): Promise<PrecedentRun[]> {
  const specs = options.specsRepo ?? envDefault('SPECS_REPO', DEFAULT_SPECS_REPO)
  const project = stripSlash(options.project)
  if (!/^[^/]+\/[^/]+$/.test(project)) {
    throw new InvalidArgumentError(`project must be owner/repo: ${project}`)
  }
  const exclude = stripSlash(options.exclude ?? '-')
  if (exclude === '' || isAbsolute(exclude)) {
    throw new InvalidArgumentError(`exclude must be a run path relative to ${specs} or -`)
  }
  if (!await isDirectory(specs)) {
    throw new InvalidArgumentError(`no specs repository: ${specs}`)
  }
  const keywords = options.keywords ?? []
  if (keywords.includes('')) throw new InvalidArgumentError('empty keyword')
  const dirs: string[] = []
  await findDirs(specs, '', dirs)
  const runs: PrecedentRun[] = []
  for (const runRel of dirs) {
    const parts = runRel.split('/')
    const match = RUN_RE.exec(parts[parts.length - 1])
    if (parts.length < 2 || match === null) continue
    if (parts.slice(0, -1).some((part) => RUN_RE.test(part))) continue
    if (exclude !== '-' &&
      (runRel === exclude || runRel.startsWith(`${exclude}/`))) continue
    const own = runRel.startsWith(`${project}/`)
    runs.push({ runRel, date: match[1], number: match[2], own, matches: [] })
  }
  runs.sort(compareRuns)
  if (keywords.length === 0) return runs
  const lowered = keywords.map((keyword) => keyword.toLowerCase())
  const found: PrecedentRun[] = []
  for (const run of runs) {
    for (const file of FILES) {
      run.matches.push(...await matchLines(join(specs, run.runRel), file, lowered))
    }
    if (run.matches.length > 0) found.push(run)
  }
  return found
}
// The text precedents.sh prints for the runs: a header "<mark> <day>-<NN> <run>" with
// * for own runs, then the matching lines as "    <file>:<line>:<text>".
export function formatPrecedents (runs: readonly PrecedentRun[]): string {
  let text = ''
  for (const run of runs) {
    text += `${run.own ? '*' : ' '} ${run.date}-${run.number} ${run.runRel}\n`
    for (const match of run.matches) {
      text += `    ${match.file}:${String(match.line)}:${match.text}\n`
    }
  }
  return text
}
