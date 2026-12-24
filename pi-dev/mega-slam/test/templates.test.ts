// cspell:ignore спека
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { cp, readFile, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { InvalidArgumentError, StepFailedError } from '../src/errors.ts'
import { isFile } from '../src/paths.ts'
import {
  ANSWER_FIELD, ROLES, STAGES, TEMPLATES_ROOT, VARIANTS, assignmentFields,
  buildAssignment, listAssignments, renderTemplate, templateFiles
} from '../src/templates.ts'
import { tempDir, write } from './helpers.ts'
// A range of source lines: a unit with its id or, without one, lines outside any rule.
type Segment = [number, number, string?]
interface SourceFile {
  variant: string
  path: string
  lines: number
  segments: Segment[]
}
interface Target {
  template?: string
  task?: string
  note?: string
  dropped?: string
}
interface Unit {
  id: string
  sha256: string
  text: string
  targets: Target[]
}
interface Trace {
  source: {
    repo: string
    dir: string
    commit: string
    files: number
    lines: number
    segments_sha256: string
  }
  files: SourceFile[]
  units: Unit[]
}
const trace: Trace = JSON.parse(
  await readFile(join(TEMPLATES_ROOT, 'trace.json'), 'utf8'))
const units = new Map(trace.units.map((unit) => [unit.id, unit]))
// The fixed values of an answer schema: the actions, results and decisions to pick from.
function constants (schema: unknown): string[] {
  if (Array.isArray(schema)) return schema.flatMap(constants)
  if (typeof schema !== 'object' || schema === null) return []
  return Object.entries(schema).flatMap(([key, value]) =>
    key === 'const' && typeof value === 'string' ? [value] : constants(value))
}
interface Branch {
  properties: Record<string, Record<string, unknown> | undefined>
  required?: string[]
}
// The object schemas of an answer, the alternatives of anyOf included.
function branches (schema: unknown): Branch[] {
  if (Array.isArray(schema)) return schema.flatMap(branches)
  if (typeof schema !== 'object' || schema === null) return []
  const own = 'properties' in schema ? [schema as Branch] : []
  return [...own, ...Object.values(schema).flatMap(branches)]
}
async function filled (stage: string, name: string, variant: string): Promise<string> {
  const fields = await assignmentFields({ stage, name, variant })
  const data = Object.fromEntries(fields.map((field) => [field, `<${field}>`]))
  return await buildAssignment({ stage, name, variant, data })
}
const TASKS = ['30', '40', '50', '60', '70', '80', '90']
// The roles that run long commands get the wait block as the first section.
const WAITING = ['executor', 'fixer', 'reviewer', 'expert']
const waitTitle = (await readFile(join(TEMPLATES_ROOT, 'common', 'wait.md'), 'utf8'))
  .split(/\r?\n/).find((line) => line.startsWith('## '))
const root = await tempDir()
after(async () => { await rm(root, { recursive: true, force: true }) })
void test('every assignment builds in every variant with all its fields filled',
  async () => {
    assert.ok(waitTitle !== undefined)
    for (const { stage, name, role, answer } of listAssignments()) {
      for (const { id: variant } of VARIANTS) {
        const fields = await assignmentFields({ stage, name, variant })
        const data = Object.fromEntries(fields.map((field) => [field, `<${field}>`]))
        const text = await buildAssignment({ stage, name, variant, data })
        assert.doesNotMatch(text, /\{\{|\}\}/, `${stage}/${name} ${variant}`)
        assert.match(text, /^# /, `${stage}/${name} ${variant}`)
        for (const field of fields) assert.ok(text.includes(`<${field}>`), field)
        for (const value of constants(answer)) {
          const where = `${stage}/${name} ${variant}: ${value}`
          assert.ok(text.includes(`\`${value}\``), where)
        }
        if (WAITING.includes(role)) {
          const first = text.split('\n').find((line) => line.startsWith('## '))
          assert.equal(first, waitTitle, `${stage}/${name} ${variant}`)
        }
      }
    }
  })
void test('the templates of a stage are exactly its registered assignments', async () => {
  for (const stage of STAGES) {
    const entries = await readdir(join(TEMPLATES_ROOT, stage), { withFileTypes: true })
    const files = entries.filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
      .map((entry) => entry.name.slice(0, -3)).sort()
    const names = listAssignments().filter((assignment) => assignment.stage === stage)
      .map((assignment) => assignment.name).sort()
    assert.deepEqual(files, names, stage)
  }
  for (const { role } of listAssignments()) assert.ok(ROLES.includes(role))
})
void test('missing, blank, unused and reserved data and unknown names are refused',
  async () => {
    const ref = { stage: 'watch', name: 'moderator-idle', variant: '06' }
    const fields = await assignmentFields(ref)
    const data = Object.fromEntries(fields.map((field) => [field, 'x']))
    const missing = Object.fromEntries(fields.slice(1).map((field) => [field, 'x']))
    const refused = [
      { ...ref, data: missing },
      { ...ref, data: { ...data, [fields[0]]: '' } },
      { ...ref, data: { ...data, [fields[0]]: ' \u00a0\t' } },
      { ...ref, data: { ...data, extra: 'x' } },
      { ...ref, data: { ...data, [ANSWER_FIELD]: '{}' } },
      { ...ref, variant: '99', data },
      { ...ref, name: 'moderator-none', data },
      { ...ref, stage: 'nowhere', data }
    ]
    for (const request of refused) {
      await assert.rejects(buildAssignment(request), InvalidArgumentError)
    }
  })
void test('inserts follow the parent variants and lose their titles and comments',
  async () => {
    const tree = join(root, 'fallback')
    const files: Record<string, string> = {
      'watch/moderator-a.md': '# Title\n\n<!-- cspell:ignore x -->\n\n' +
        '{{> common/part}}\n\n{{> variant/slot}}\n\n{{> common/variant/deep}}\n',
      'common/part.md': '# Part\n\nPart {{one}}.\n',
      'watch/variants/03/slot.md': '# Slot\n\nSlot 03.\n',
      'watch/variants/05/slot.md': '# Slot\n\nSlot 05.\n',
      'common/variants/03/deep.md': '# Deep\n\n<!-- note -->\nDeep {{two}}.\n'
    }
    for (const [path, text] of Object.entries(files)) await write(join(tree, path), text)
    const data = { one: '1', two: '{{one}}' }
    const render = async (variant: string): Promise<string> => await renderTemplate({
      root: tree, stage: 'watch', name: 'moderator-a', variant, data
    })
    assert.equal(await render('06'), '# Title\n\nPart 1.\n\nSlot 05.\n\nDeep {{one}}.\n')
    assert.equal(await render('04'), '# Title\n\nPart 1.\n\nSlot 03.\n\nDeep {{one}}.\n')
  })
void test('line endings, a BOM and spaces around include lines keep the result',
  async () => {
    const tree = join(root, 'crlf')
    const files: Record<string, string> = {
      'watch/moderator-b.md': '# Title\n\n<!-- note -->\n\n  {{> common/part}}\u00a0\n' +
        '\n\t{{> variant/slot}}\n',
      'common/part.md': '# Part\n\nPart {{one}}.\n',
      'watch/variants/03/slot.md': '# Slot\n\nSlot 03.\n'
    }
    for (const [path, text] of Object.entries(files)) {
      await write(join(tree, path), `\ufeff${text.replaceAll('\n', '\r\n')}`)
    }
    const text = await renderTemplate({
      root: tree, stage: 'watch', name: 'moderator-b', variant: '06', data: { one: '1' }
    })
    assert.equal(text, '# Title\n\nPart 1.\n\nSlot 03.\n')
  })
void test('cycles, missing inserts and stray braces fail the step', async () => {
  const tree = join(root, 'broken')
  const files: Record<string, string> = {
    'watch/moderator-cycle.md': '# C\n\n{{> common/a}}\n',
    'common/a.md': '# A\n\n{{> common/b}}\n',
    'common/b.md': '# B\n\n{{> common/a}}\n',
    'watch/moderator-missing.md': '# M\n\n{{> variant/none}}\n',
    'watch/moderator-syntax.md': '# S\n\n{{ bad }}\n'
  }
  for (const [path, text] of Object.entries(files)) await write(join(tree, path), text)
  for (const name of ['moderator-cycle', 'moderator-missing', 'moderator-syntax']) {
    await assert.rejects(
      renderTemplate({ root: tree, stage: 'watch', name, variant: '06', data: {} }),
      StepFailedError, name)
  }
})
void test('trace segments cover each source file from the first line to the last', () => {
  assert.match(trace.source.commit, /^[0-9a-f]{40}$/)
  const variants = VARIANTS.map((variant) => variant.id)
  const keys = new Set<string>()
  for (const file of trace.files) {
    const key = `${file.variant} ${file.path}`
    assert.ok(!keys.has(key), key)
    keys.add(key)
    assert.ok(variants.includes(file.variant), key)
    let next = 1
    for (const [start, end, id] of file.segments) {
      assert.equal(start, next, `${key}:${start}`)
      assert.ok(end >= start, `${key}:${start}`)
      if (id !== undefined) {
        const unit = units.get(id)
        assert.ok(unit !== undefined, id)
        assert.equal(unit.text.split('\n').length - 1, end - start + 1, `${key}:${start}`)
      }
      next = end + 1
    }
    assert.equal(next - 1, file.lines, key)
  }
  // A lost file entry leaves the rest consistent; only the recorded totals show it.
  assert.equal(trace.files.length, trace.source.files)
  assert.equal(trace.files.reduce((sum, file) => sum + file.lines, 0), trace.source.lines)
  // A rule turned into a gap keeps every range whole; only the digest of the units shows
  // it. The segments follow the sources at the commit, so only a new commit renews it.
  const listing = trace.files.flatMap((file) => file.segments
    .filter((segment) => segment[2] !== undefined)
    .map((segment) => [file.variant, file.path, ...segment].join(' ') + '\n'))
  assert.equal(createHash('sha256').update(listing.join('')).digest('hex'),
    trace.source.segments_sha256)
})
void test('each trace unit matches its hash, occurs in a source and has existing targets',
  async () => {
    assert.equal(units.size, trace.units.length)
    const used = new Set(trace.files.flatMap((file) => file.segments)
      .map((segment) => segment[2]))
    for (const unit of trace.units) {
      assert.ok(unit.text.endsWith('\n'), unit.id)
      assert.equal(createHash('sha256').update(unit.text).digest('hex'), unit.sha256,
        unit.id)
      assert.ok(used.has(unit.id), unit.id)
      assert.ok(unit.targets.length > 0, unit.id)
      for (const target of unit.targets) {
        const keys = target.task !== undefined ? 2 : 1
        assert.equal(Object.keys(target).length, keys, unit.id)
        if (target.template !== undefined) {
          assert.ok(target.template.endsWith('.md'), unit.id)
          assert.ok(await isFile(join(TEMPLATES_ROOT, target.template)), target.template)
        } else if (target.task !== undefined) {
          assert.ok(TASKS.includes(target.task), unit.id)
          assert.ok((target.note ?? '') !== '', unit.id)
        } else {
          assert.ok((target.dropped ?? '') !== '', unit.id)
        }
      }
    }
  })
void test('each template target of the trace is part of some assignment', async () => {
  const used = new Map<string, Set<string>>()
  for (const { id: variant } of VARIANTS) {
    const files = new Set<string>()
    for (const { stage, name } of listAssignments()) {
      const ref = { root: TEMPLATES_ROOT, stage, name, variant }
      for (const file of await templateFiles(ref)) files.add(file)
    }
    used.set(variant, files)
  }
  const all = new Set([...used.values()].flatMap((files) => [...files]))
  const sources = new Map<string, Set<string>>()
  for (const file of trace.files) {
    for (const segment of file.segments) {
      const id = segment[2]
      if (id === undefined) continue
      sources.set(id, (sources.get(id) ?? new Set<string>()).add(file.variant))
    }
  }
  for (const unit of trace.units) {
    const templates = unit.targets.flatMap(({ template }) =>
      template === undefined ? [] : [template])
    for (const template of templates) {
      assert.ok(all.has(template), `${unit.id} ${template}`)
    }
    // A rule of a variant reaches the assignments of that variant, not only of another.
    if (templates.length === 0) continue
    for (const variant of sources.get(unit.id) ?? []) {
      const files = used.get(variant) ?? new Set<string>()
      const where = `${unit.id} ${variant}`
      assert.ok(templates.some((template) => files.has(template)), where)
    }
  }
})
void test('an architect writing a spec or a fix spec gets the tests rules', async () => {
  const forms = /^common\/variants\/\d+\/(spec-rules|fix-spec)\.md$/
  for (const { stage, name, role } of listAssignments()) {
    if (role !== 'architect') continue
    for (const { id: variant } of VARIANTS) {
      const files = await templateFiles({ root: TEMPLATES_ROOT, stage, name, variant })
      if (files.some((file) => forms.test(file))) {
        assert.ok(files.includes('common/tests.md'), `${stage}/${name} ${variant}`)
      }
    }
  }
})
void test('every full review of a spec gets the form criteria', async () => {
  for (const { stage, name, answer } of listAssignments()) {
    const full = branches(answer).some((branch) => 'verdict' in branch.properties)
    if (stage !== 'spec-review' || !full) continue
    for (const { id: variant } of VARIANTS) {
      const files = await templateFiles({ root: TEMPLATES_ROOT, stage, name, variant })
      const rules = /^common\/variants\/\d+\/spec-rules\.md$/
      assert.ok(files.some((file) => rules.test(file)), `${stage}/${name} ${variant}`)
    }
  }
})
void test('the answers hold what the rules of the roles ask for', () => {
  const answers = new Map(listAssignments().map(({ stage, name, answer }) =>
    [`${stage}/${name}`, answer]))
  const having = (key: string, field: string, value: string): Branch[] =>
    branches(answers.get(key)).filter((b) => b.properties[field]?.const === value)
  // Facts, precedents and the user stay reachable at every stage of a spec.
  for (const [key, answer] of answers) {
    if (!/^(inspection|spec-review|execution)\/architect-/.test(key)) continue
    for (const action of ['inspect', 'precedents', 'ask']) {
      assert.ok(constants(answer).includes(action), `${key}: ${action}`)
    }
    // A disputable decision goes to a consultation, by an action or by a remark flag.
    const disputable = JSON.stringify(answer).includes('"disputable"')
    assert.ok(constants(answer).includes('consult') || disputable, `${key}: consult`)
  }
  for (const key of ['inspection/architect-start', 'inspection/architect-next']) {
    assert.equal(having(key, 'action', 'consult').length, 1, key)
    for (const branch of having(key, 'action', 'precedents')) {
      assert.ok('questions_path' in branch.properties, key)
    }
  }
  for (const key of ['spec-review/architect-remarks', 'execution/architect-final']) {
    const accepted = having(key, 'decision', 'accept')
    assert.equal(accepted.length, 1, key)
    for (const field of ['property', 'scope']) {
      assert.ok(accepted[0].required?.includes(field) === true, `${key}: ${field}`)
    }
  }
  const fixes = [...having('execution/architect-check', 'result', 'fix'),
    ...having('execution/architect-final', 'action', 'fix')]
  assert.equal(fixes.length, 2)
  for (const branch of fixes) assert.ok('valve' in branch.properties)
  const models = branches(answers.get('setup/moderator-setup'))
    .find((b) => 'architect' in b.properties)
  assert.ok(models !== undefined)
  // The schema keeps the shape only; setupProblems counts the models.
  assert.equal(models.properties.architect?.maxItems, undefined)
  for (const role of ['executor', 'fixer_simple', 'fixer_complex']) {
    assert.equal(models.properties[role]?.minItems, undefined, role)
  }
})
void test('the wait example bounds the reading of the log too', async () => {
  const wait = await readFile(join(TEMPLATES_ROOT, 'common', 'wait.md'), 'utf8')
  const example = wait.split(/\r?\n/).find((line) => line.includes('until ssh'))
  assert.ok(example !== undefined)
  assert.match(example.slice(example.lastIndexOf("'; ") + 3), /^timeout \d+ /)
})
void test('a role applying snippets stops on one it cannot place', async () => {
  for (const { stage, name, role } of listAssignments()) {
    if (role !== 'executor' && role !== 'fixer') continue
    for (const { id: variant } of VARIANTS) {
      const text = await filled(stage, name, variant)
      if (!text.includes('«было» на «стало»')) continue
      assert.ok(text.includes('«было» не найдено или не единственное'),
        `${stage}/${name} ${variant}`)
    }
  }
})
void test('a spec set holds the diff of full replacements', async () => {
  let sets = 0
  for (const { stage, name } of listAssignments()) {
    for (const { id: variant } of VARIANTS) {
      for (const line of (await filled(stage, name, variant)).split('\n')) {
        if (!line.startsWith('- Комплект спеки')) continue
        sets++
        assert.ok(line.includes('<спека>-replace.diff'), `${stage}/${name} ${variant}`)
      }
    }
  }
  assert.ok(sets > 0)
})
void test('the inserts of a stage variant are named after a role', async () => {
  for (const stage of STAGES) {
    for (const { id: variant } of VARIANTS) {
      const dir = join(TEMPLATES_ROOT, stage, 'variants', variant)
      const files = await readdir(dir).catch(() => [])
      for (const file of files) {
        assert.ok(ROLES.some((role) => file.startsWith(`${role}-`)), `${dir}/${file}`)
      }
    }
  }
})
void test('the sections of an assignment have distinct titles', async () => {
  for (const { stage, name } of listAssignments()) {
    for (const { id: variant } of VARIANTS) {
      const titles = (await filled(stage, name, variant)).split('\n')
        .filter((line) => line.startsWith('## '))
      assert.equal(new Set(titles).size, titles.length, `${stage}/${name} ${variant}`)
    }
  }
})
void test('an answer insert without the schema field keeps the assignments valid',
  async () => {
    const tree = join(root, 'transport')
    await cp(TEMPLATES_ROOT, tree, { recursive: true })
    await write(join(tree, 'common', 'answer.md'),
      '# Вставка\n\n## Способ ответа\n\n- Ответ – вызовом инструмента.\n')
    const ref = { stage: 'watch', name: 'moderator-idle', variant: '06' }
    const fields = await assignmentFields(ref)
    const data = Object.fromEntries(fields.map((field) => [field, 'x']))
    const text = await buildAssignment({ ...ref, data, root: tree })
    assert.ok(text.includes('- Ответ – вызовом инструмента.'))
    assert.ok(!text.includes('"anyOf"'))
  })
