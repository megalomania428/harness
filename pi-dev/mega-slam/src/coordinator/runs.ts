// cspell:ignore форк форке
import type { Dirent } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { loadState, type RunState } from '../core/state.ts'
import { envDefault } from '../paths.ts'
import { DEFAULT_SPECS_REPO } from '../run-dir.ts'

// createRunDir makes <owner>/<repo>/[<topic>/]<day>-<NN>-<slug>, and a repository right
// under the file system root has no <owner>: a run directory is the second to the fourth
// name from the specs repository.
const MIN_RUN_DEPTH = 2
const RUN_DEPTH = 4
const RUN_NAME = /^\d{8}-\d{2}-/
const UNREAD_SHOWN = 5

function message (error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isMissing (error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT'
}

// A relative root stays relative: the start of a run saves runDir as join(root, runRel),
// and loadState takes only that very path. '.' drops a trailing slash.
function specsRoot (): string {
  return join(envDefault('SPECS_REPO', DEFAULT_SPECS_REPO), '.')
}

// The saved state of a run by its path from the specs repository or an absolute one.
export async function loadRun (argument: string): Promise<RunState> {
  const runDir = isAbsolute(argument)
    ? resolve(argument)
    : join(specsRoot(), argument, '.')
  try {
    return await loadState(runDir)
  } catch (error) {
    throw new Error(`прогон ${argument} не прочитан: ${message(error)}`, { cause: error })
  }
}

function bindHint (sessionId: string, run: string | undefined): string {
  const fork = run === undefined
    ? ''
    : `форк координатора – командой /mega-slam attach ${run} в форке, `
  return `привязывает человек: ${fork}любую сессию – командой ` +
    `/mega-slam coordinator ${sessionId} в сессии регламента`
}

// The same words for a stranger and for a former coordinator: the state keeps no former
// ones, and the present one is not theirs to know.
export function checkCoordinator (state: Readonly<RunState>, sessionId: string): void {
  if (state.coordinator?.sessionId === sessionId) return
  // /mega-slam attach takes a path with a space for a new task.
  const run = /\s/.test(state.runRel) ? undefined : state.runRel
  throw new Error(`сессия ${sessionId} не координатор прогона ${state.runRel}; ` +
    bindHint(sessionId, run))
}

interface Search {
  runDirs: string[]
  // Directories and states that exist but cannot be read.
  unread: string[]
}

async function walk (parent: string, depth: number, search: Search): Promise<void> {
  let entries: Dirent[]
  try {
    entries = await readdir(parent, { withFileTypes: true })
  } catch (error) {
    // A directory below the root may go while the search runs.
    if (depth === 1 || !isMissing(error)) search.unread.push(parent)
    return
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === '.git') continue
    const path = join(parent, entry.name)
    if (depth >= MIN_RUN_DEPTH && RUN_NAME.test(entry.name)) search.runDirs.push(path)
    // A topic may be named like a run.
    if (depth < RUN_DEPTH) await walk(path, depth + 1, search)
  }
}

export interface SelectedRun {
  state: RunState
  // What the search could not read: another run of the session may be there.
  unread: string[]
}

// The run a session coordinates: the named one, otherwise its only unfinished run.
export async function selectRun (
  argument: string | undefined, sessionId: string
): Promise<SelectedRun> {
  const named = argument?.trim() ?? ''
  if (named !== '') {
    const state = await loadRun(named)
    checkCoordinator(state, sessionId)
    return { state, unread: [] }
  }
  const root = specsRoot()
  const search: Search = { runDirs: [], unread: [] }
  await walk(root, 1, search)
  const own: RunState[] = []
  for (const runDir of search.runDirs) {
    try {
      const state = await loadState(runDir)
      if (state.coordinator?.sessionId === sessionId) own.push(state)
    } catch (error) {
      // The run directories of the skills have no state.
      if (!isMissing(error)) search.unread.push(runDir)
    }
  }
  const { unread } = search
  const active = own.filter((state) => state.phase !== 'done')
  if (active.length === 1) return { state: active[0], unread }
  const names = (active.length > 0 ? active : own).map((state) => state.runRel).join(', ')
  const hint = bindHint(sessionId, '<путь прогона>')
  let refusal = `сессия ${sessionId} не координатор ни одного прогона в ${root}; ${hint}`
  if (active.length > 1) {
    refusal = `сессия ${sessionId} – координатор нескольких прогонов, укажи run: ` +
      names
  } else if (own.length > 0) {
    refusal = `незавершённых прогонов у сессии ${sessionId} нет, завершённый ` +
      `читается по run: ${names}; ${hint}`
  }
  throw new Error([refusal, ...unreadLines(unread)].join('\n'))
}

export function unreadLines (unread: readonly string[]): string[] {
  if (unread.length === 0) return []
  const rest = unread.length - UNREAD_SHOWN
  const more = rest > 0 ? ` и ещё ${String(rest)}` : ''
  return [`поиск не прочитал: ${unread.slice(0, UNREAD_SHOWN).join(', ')}${more}`]
}
