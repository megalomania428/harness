// cspell:ignore comsplit
import { readFile } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { InvalidArgumentError, StepFailedError } from './errors.ts'
import { isFile } from './paths.ts'
import { answers as execution } from './templates/execution/answers.ts'
import { answers as inspection } from './templates/inspection/answers.ts'
import { answers as setup } from './templates/setup/answers.ts'
import { answers as specReview } from './templates/spec-review/answers.ts'
import { answers as watch } from './templates/watch/answers.ts'
export type JsonSchema = Record<string, unknown>
export interface Variant {
  id: string
  // Where the variant has no insert of its own, the insert of the parent applies.
  parent?: string
  title: string
}
// The architect types, one per variant of the spawn-spec-comsplit2 skill; a new variant
// only adds the inserts where its rules differ from those of its parent.
export const VARIANTS: readonly Variant[] = [
  { id: '03', title: 'spec with code for a weak model' },
  { id: '04', parent: '03', title: 'spec without code: declarations and data only' },
  { id: '05', parent: '03', title: 'spec with code, places by line numbers' },
  { id: '06', parent: '05', title: 'spec with code, places by symbols' }
]
export const ROLES = [
  'moderator', 'architect', 'scout', 'reviewer', 'executor', 'fixer', 'expert'
] as const
export type Role = typeof ROLES[number]
// A stage directory belongs to the task of the stage, common/ to the run core.
export const STAGES = [
  'setup', 'inspection', 'spec-review', 'execution', 'watch'
] as const
export type Stage = typeof STAGES[number]
export interface Assignment {
  stage: Stage
  // The template file name without .md, the role first: reviewer-review.
  name: string
  role: Role
  answer: JsonSchema
}
export interface AssignmentRef {
  stage: string
  name: string
  variant: string
}
export interface AssignmentRequest extends AssignmentRef {
  // A value for every field of the template and nothing else.
  data: Readonly<Record<string, string>>
  // A tree with the same assignments in place of the package templates.
  root?: string
}
export interface RenderOptions extends AssignmentRef {
  root: string
  data: Readonly<Record<string, string>>
}
// The builder fills this field with the answer schema of the assignment.
export const ANSWER_FIELD = 'answer_schema'
export const TEMPLATES_ROOT = fileURLToPath(new URL('./templates/', import.meta.url))
const ANSWERS: Readonly<Record<Stage, Readonly<Record<string, JsonSchema>>>> = {
  setup, inspection, 'spec-review': specReview, execution, watch
}
const NAME_RE = /^[a-z][a-z0-9-]*$/
const FIELD_RE = /\{\{([a-z][a-z0-9_]*)\}\}/g
const INCLUDE_RE = /^\{\{> (common\/variant|common|variant)\/([a-z][a-z0-9-]*)\}\}$/
const COMMENT_RE = /^<!--.*-->$/
const MAX_DEPTH = 8
export function listAssignments (): Assignment[] {
  const list: Assignment[] = []
  for (const stage of STAGES) {
    for (const [name, answer] of Object.entries(ANSWERS[stage])) {
      const role = ROLES.find((role) => name.startsWith(`${role}-`))
      if (role === undefined) throw new StepFailedError(`no role in assignment ${name}`)
      list.push({ stage, name, role, answer })
    }
  }
  return list
}
function variantChain (id: string): string[] {
  const chain: string[] = []
  let current: string | undefined = id
  while (current !== undefined) {
    const next = VARIANTS.find((variant) => variant.id === current)
    if (next === undefined) throw new InvalidArgumentError(`unknown variant ${current}`)
    chain.push(next.id)
    current = next.parent
  }
  return chain
}
async function resolveInclude (
  options: RenderOptions, scope: string, name: string
): Promise<string> {
  if (scope === 'common') return join(options.root, 'common', `${name}.md`)
  const base = scope === 'variant'
    ? join(options.root, options.stage, 'variants')
    : join(options.root, 'common', 'variants')
  for (const variant of variantChain(options.variant)) {
    const path = join(base, variant, `${name}.md`)
    if (await isFile(path)) return path
  }
  throw new StepFailedError(
    `no insert ${scope}/${name} for variant ${options.variant} in ${base}`)
}
// Checks that every {{ in the line opens a field and every }} closes one.
function checkBraces (line: string, path: string): void {
  const rest = line.replace(FIELD_RE, '')
  if (rest.includes('{{') || rest.includes('}}')) {
    throw new StepFailedError(`bad template syntax in ${path}: ${line}`)
  }
}
// Expands includes depth first. Full-line HTML comments are dropped everywhere; an
// included file also loses its title, which only keeps the file valid Markdown. Line
// endings, a BOM and spaces around an include line come from editors and checkouts
// and do not change the meaning of a template.
async function expand (
  options: RenderOptions, path: string, stack: readonly string[], used: Set<string>
): Promise<string> {
  if (stack.includes(path)) {
    throw new StepFailedError(`include cycle: ${[...stack, path].join(' -> ')}`)
  }
  if (stack.length > MAX_DEPTH) throw new StepFailedError(`includes too deep at ${path}`)
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    throw new StepFailedError(`cannot read template ${path}`, { cause: error })
  }
  used.add(path)
  let lines = text.replace(/^\uFEFF/, '').split(/\r?\n/)
    .filter((line) => !COMMENT_RE.test(line.trim()))
  if (stack.length > 0 && lines.length > 0 && lines[0].startsWith('# ')) {
    lines = lines.slice(1)
  }
  const out: string[] = []
  for (const line of lines) {
    const include = INCLUDE_RE.exec(line.trim())
    if (include !== null) {
      const target = await resolveInclude(options, include[1], include[2])
      out.push(await expand(options, target, [...stack, path], used))
    } else {
      checkBraces(line, path)
      out.push(line)
    }
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').replace(/^\n+|\n+$/g, '')
}
async function expandTop (
  options: RenderOptions, used = new Set<string>()
): Promise<string> {
  if (!(STAGES as readonly string[]).includes(options.stage)) {
    throw new InvalidArgumentError(`unknown stage ${options.stage}`)
  }
  if (!NAME_RE.test(options.name)) {
    throw new InvalidArgumentError(`bad assignment name ${options.name}`)
  }
  variantChain(options.variant)
  const path = join(options.root, options.stage, `${options.name}.md`)
  return `${await expand(options, path, [], used)}\n`
}
function fieldsOf (text: string): string[] {
  const names = new Set<string>()
  for (const match of text.matchAll(FIELD_RE)) names.add(match[1])
  return [...names].sort()
}
// Renders a template of any root; the data has to name exactly the fields the expanded
// template uses, each with a value that is not blank: an empty path or list would leave
// an assignment without the thing it names. Values are inserted as they are and never
// scanned for fields.
export async function renderTemplate (options: RenderOptions): Promise<string> {
  const text = await expandTop(options)
  const fields = fieldsOf(text)
  const missing = fields.filter((name) => !Object.hasOwn(options.data, name) ||
    options.data[name].trim() === '')
  const unused = Object.keys(options.data).filter((name) => !fields.includes(name))
  if (missing.length > 0) {
    throw new InvalidArgumentError(`missing data for ${missing.join(', ')}`)
  }
  if (unused.length > 0) {
    throw new InvalidArgumentError(`unused data ${unused.join(', ')}`)
  }
  return text.replace(FIELD_RE, (_match, name: string) => options.data[name])
}
export async function templateFields (
  options: Omit<RenderOptions, 'data'>
): Promise<string[]> {
  return fieldsOf(await expandTop({ ...options, data: {} }))
}
// The files an assignment is assembled from, relative to the root with / separators,
// the form of the template targets in trace.json.
export async function templateFiles (
  options: Omit<RenderOptions, 'data'>
): Promise<string[]> {
  const used = new Set<string>()
  await expandTop({ ...options, data: {} }, used)
  return [...used].map((path) => relative(options.root, path).split(sep).join('/'))
    .sort()
}
function answerOf (ref: AssignmentRef): JsonSchema {
  const answers = (STAGES as readonly string[]).includes(ref.stage)
    ? ANSWERS[ref.stage as Stage]
    : undefined
  if (answers === undefined) throw new InvalidArgumentError(`unknown stage ${ref.stage}`)
  if (!Object.hasOwn(answers, ref.name)) {
    throw new InvalidArgumentError(`unknown assignment ${ref.stage}/${ref.name}`)
  }
  return answers[ref.name]
}
// The data fields of an assignment besides the answer schema the builder fills.
export async function assignmentFields (ref: AssignmentRef): Promise<string[]> {
  answerOf(ref)
  const fields = await templateFields({ ...ref, root: TEMPLATES_ROOT })
  return fields.filter((name) => name !== ANSWER_FIELD)
}
export async function buildAssignment (request: AssignmentRequest): Promise<string> {
  const answer = answerOf(request)
  if (Object.hasOwn(request.data, ANSWER_FIELD)) {
    throw new InvalidArgumentError(`${ANSWER_FIELD} is filled by the builder`)
  }
  const ref = { stage: request.stage, name: request.name, variant: request.variant }
  const root = request.root ?? TEMPLATES_ROOT
  // The schema goes only where the template asks for it: an insert of the answer
  // transport without the field, a tool schema for one, keeps every assignment valid.
  const fields = await templateFields({ ...ref, root })
  const data = fields.includes(ANSWER_FIELD)
    ? { ...request.data, [ANSWER_FIELD]: JSON.stringify(answer, null, 2) }
    : request.data
  return await renderTemplate({ ...ref, root, data })
}
