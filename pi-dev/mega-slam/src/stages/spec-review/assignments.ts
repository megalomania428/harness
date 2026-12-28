// cspell:ignore ревью ревьюер ревьюера ревьюеру ревьюером
import { readdir, readFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { pad2 } from '../../core/fs.ts'
import { modelArgument, type ModelChoice } from '../../core/models.ts'
import type { RequestSpec } from '../../core/stage.ts'
import type { Role } from '../../templates.ts'
import { isFile, pathExists } from '../../paths.ts'
import type { Remark } from './remarks.ts'
import { parseRemarks, type ParsedRemarks, type Verdict } from './remarks-parse.ts'
// Not tied to stage 2: the final review hands its own templates, stage number and
// participants to the same code.
export interface Reviewer {
  // The model argument of the request: provider/id:thinking.
  model: string
  // The model part in the names of the files of the reviewer.
  name: string
}
// How the texts of the regulation name a participant of a round by its role.
export interface Noun {
  one: string
  of: string
  to: string
  by: string
}
export function nounOf (role: Role): Noun {
  return role === 'expert'
    ? { one: 'эксперт', of: 'эксперта', to: 'эксперту', by: 'экспертом' }
    : { one: 'ревьюер', of: 'ревьюера', to: 'ревьюеру', by: 'ревьюером' }
}
export interface ReviewFiles {
  plan: string
  review: string
}
export interface ReviewCheck {
  problems: string[]
  // Only without problems.
  parsed?: ParsedRemarks
}
const SET_PARTS = ['.md', '-files/', '-edits/', '-replace.diff']
// Summaries of stage 1 and of the turns of later stages, not the reports of scouts; a
// turn after the 99th has three digits.
const FACTS_RE = /^facts-(?:[0-9]-)?[0-9]{2,}\.md$/
const OPTIONAL = ['decisions.md', 'autonomous-decisions.md', 'criteria.md', 'deferred.md']
// An absolute path in backticks, spaces allowed; a :line or :from-to after it is dropped
// unless the file has that name.
const REFERENCE_RE = /`(\/[^`\n]+)`/g
const LINE_RE = /:[0-9]+(?:-[0-9]+)?$/
function modelPart (choice: ModelChoice): string {
  return choice.id.slice(choice.id.indexOf('/') + 1).replace(/[^A-Za-z0-9._-]+/g, '-')
}
function shared (names: readonly string[], name: string): boolean {
  return names.indexOf(name) !== names.lastIndexOf(name)
}
// The model part of the id names the files, as in the skill; the level and then a
// number come only to tell apart the reviewers that share it.
export function reviewers (choices: readonly ModelChoice[]): Reviewer[] {
  const parts = choices.map(modelPart)
  const leveled = choices.map((choice, index) => shared(parts, parts[index])
    ? `${parts[index]}-${choice.thinking}`
    : parts[index])
  return choices.map((choice, index) => ({
    model: modelArgument(choice),
    name: shared(leveled, leveled[index])
      ? `${leveled[index]}-${String(index + 1)}`
      : leveled[index]
  }))
}
export function reviewFiles (
  runDir: string, role: Role, stageNo: string, round: number, reviewer: Reviewer
): ReviewFiles {
  const tail = `${stageNo}-${pad2(round)}-${reviewer.name}.md`
  return {
    plan: join(runDir, `plan-${role}-${tail}`),
    review: join(runDir, `review-${tail}`)
  }
}
// A part of the spec set of the flat layout next to spec-v<NN>.md: -files, -edits,
// -replace.diff, or -replace of the labelled layout of the skill.
export function specPart (specPath: string, suffix: string): string {
  return `${specPath.replace(/\.md$/, '')}${suffix}`
}
// The existing parts of the set of a spec version in the flat layout of the package.
export async function specSet (specPath: string): Promise<string> {
  const parts: string[] = []
  for (const part of SET_PARTS) {
    const path = part === '.md' ? specPath : specPart(specPath, part)
    if (await pathExists(path)) parts.push(path)
  }
  return parts.join(', ')
}
// Text in backticks is no checked path: one under a closed directory, too long or on a
// failing volume is no file of the list rather than a stop of the entry.
async function referenced (path: string): Promise<boolean> {
  try {
    return await isFile(path)
  } catch {
    return false
  }
}
async function references (path: string, runDir: string): Promise<string[]> {
  if (!await isFile(path)) return []
  const found: string[] = []
  for (const match of (await readFile(path, 'utf8')).matchAll(REFERENCE_RE)) {
    const target = await referenced(match[1]) ? match[1] : match[1].replace(LINE_RE, '')
    if (!relative(runDir, target).startsWith('..')) continue
    if (await referenced(target)) found.push(target)
  }
  return found
}
// The closed list of review-cycle.md: the contract files, every summary of facts, the
// optional files that exist, the plan of the run and the files task.md and
// decisions.md name by an absolute path outside the run directory, then the extra ones.
export async function reviewInputs (
  runDir: string, planPath: string | undefined, extra: readonly string[] = []
): Promise<string> {
  // By the number of the turn: facts-2-100.md comes after facts-2-99.md.
  const names = (await readdir(runDir)).filter((name) => FACTS_RE.test(name))
    .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
  const files = [join(runDir, 'task.md'), ...names.map((name) => join(runDir, name))]
  for (const name of OPTIONAL) {
    if (await isFile(join(runDir, name))) files.push(join(runDir, name))
  }
  if (planPath !== undefined && await isFile(planPath)) files.push(planPath)
  for (const name of ['task.md', 'decisions.md']) {
    files.push(...await references(join(runDir, name), runDir))
  }
  files.push(...extra)
  return [...new Set(files)].map((file) => `\`${file}\``).join(', ')
}
export function reviewRequest (
  reviewer: Reviewer, files: ReviewFiles,
  base: {
    role: Role
    template: { stage: string, name: string }
    stageNo: string
    data: Readonly<Record<string, string>>
    purpose: string
    // A repeated round writes no plan, so its template has no plan_path.
    plan?: boolean
  },
  preface?: string
): RequestSpec {
  return {
    role: base.role,
    model: reviewer.model,
    template: base.template,
    stageNo: base.stageNo,
    data: {
      ...base.data,
      ...(base.plan === false ? {} : { plan_path: files.plan }),
      review_path: files.review
    },
    purpose: base.purpose,
    ...(preface === undefined ? {} : { preface })
  }
}
async function written (path: string): Promise<string | undefined> {
  if (!await isFile(path)) return undefined
  const text = await readFile(path, 'utf8')
  return text.trim() === '' ? undefined : text
}
// What goes back to the same reviewer: a wrong path or verdict in the answer, a missing
// plan where the round needs one and the problems of the remarks file. BLOCKED may come
// before the plan, when the reviewer cannot even start it.
export async function checkReview (input: {
  value: unknown
  files: ReviewFiles
  plan: boolean
  prior: readonly Remark[]
}): Promise<ReviewCheck> {
  const answer = input.value as { verdict: Verdict, path: string }
  const problems: string[] = []
  if (answer.path !== input.files.review) {
    problems.push(`путь ответа ${answer.path} – не файл замечаний задания ` +
      input.files.review)
  }
  const text = await written(input.files.review)
  const parsed = text === undefined
    ? undefined
    : parseRemarks(text, { kind: 'review', prior: input.prior })
  if (input.plan && parsed?.verdict !== 'BLOCKED' &&
    await written(input.files.plan) === undefined) {
    problems.push(`нет плана ${input.files.plan} или он пуст`)
  }
  if (parsed === undefined) {
    problems.push(`нет файла замечаний ${input.files.review} или он пуст`)
    return { problems }
  }
  problems.push(...parsed.problems)
  if (parsed.verdict !== undefined && parsed.verdict !== answer.verdict) {
    problems.push(`вердикт ответа ${answer.verdict} не равен первой строке файла ` +
      `замечаний ${parsed.verdict}`)
  }
  return problems.length === 0 ? { problems, parsed } : { problems }
}
