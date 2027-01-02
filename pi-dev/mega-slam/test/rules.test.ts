import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { isFile } from '../src/paths.ts'
import {
  listAssignments, TEMPLATES_ROOT, templateFiles, VARIANTS
} from '../src/templates.ts'
import { PACKAGE_ROOT, table, variantsOf } from './rules.ts'
const ID_RE = /^R\d{3}$/
const MARK_RE = /^\s*<!-- (R\d{3}) -->$/
// The fields of the answers a role chooses by, and the lists of values that are not
// choices: a new list of values has to join one of them.
const CHOICES = ['action', 'mode', 'result', 'decision', 'verdict', 'status']
const VALUES = ['severity', 'complexity']
// The values of the choices in an answer schema. A list in the items of a field or in
// its anyOf branches belongs to that field.
function choices (schema: unknown, where: string, field = 'no field'): string[] {
  if (typeof schema !== 'object' || schema === null) return []
  const found = Object.entries(schema).flatMap(([key, value]) => key === 'properties'
    ? Object.entries(value as object)
      .flatMap(([name, item]) => choices(item, where, name))
    : choices(value, where, field))
  const fixed: string[] = 'const' in schema
    ? [schema.const as string]
    : 'enum' in schema ? schema.enum as string[] : []
  if (fixed.length === 0 || VALUES.includes(field)) return found
  assert.ok(CHOICES.includes(field), `${where}: ${field} is a choice or not`)
  return [...fixed, ...found]
}
void test('the rules have numbers of their own and places, the dropped ones reasons',
  () => {
    const ids = [...table.rules, ...table.dropped].map((rule) => rule.id)
    assert.equal(new Set(ids).size, ids.length)
    for (const { id, text } of [...table.rules, ...table.dropped]) {
      assert.match(id, ID_RE)
      assert.notEqual(text.trim(), '', id)
    }
    for (const { id, templates = [], tests = [], stand = [] } of table.rules) {
      assert.ok(templates.length + tests.length + stand.length > 0, `${id}: no place`)
      for (const { file, roles, variants } of templates) {
        assert.ok(roles.length > 0, `${id}: ${file} without roles`)
        assert.notEqual(variants?.length, 0, `${id}: ${file} without variants`)
      }
    }
    for (const { id, reason, date } of table.dropped) {
      assert.notEqual(reason.trim(), '', `${id}: no reason`)
      assert.match(date, /^\d{4}-\d{2}-\d{2}$/, id)
    }
  })
void test('the test files and the scenarios of the rules exist', async () => {
  for (const { id, tests = [], stand = [] } of table.rules) {
    for (const { file } of tests) {
      // npm test checks the names after the run and runs only these files.
      assert.match(file, /^[a-z0-9-]+\.test\.ts$/, id)
      assert.ok(await isFile(join(PACKAGE_ROOT, 'test', file)), `${id}: ${file}`)
    }
    for (const file of stand) {
      assert.match(file, /^stand\/.+\.test\.ts$/, id)
      assert.ok(await isFile(join(PACKAGE_ROOT, file)), `${id}: ${file}`)
    }
  }
})
void test('the marks of the templates are the places of the rules', async () => {
  const marks: string[] = []
  for (const file of await readdir(TEMPLATES_ROOT, { recursive: true })) {
    if (!file.endsWith('.md')) continue
    const source = await readFile(join(TEMPLATES_ROOT, file), 'utf8')
    for (const line of source.split(/\r?\n/)) {
      const mark = MARK_RE.exec(line)
      // The builder leaves any other form of a mark in the assignment.
      if (mark === null) assert.doesNotMatch(line, /<!--\s*R\d/, file)
      else marks.push(`${file}: ${mark[1]}`)
    }
  }
  // A file has several places in a rule when its roles differ between the variants.
  const places = new Set(table.rules.flatMap(({ id, templates = [] }) =>
    templates.map(({ file }) => `${file}: ${id}`)))
  assert.deepEqual(marks.sort(), [...places].sort())
})
void test('a rule of a template reaches its roles in its variants', async () => {
  const reached = new Set<string>()
  for (const { stage, name, role } of listAssignments()) {
    for (const { id: variant } of VARIANTS) {
      const files = await templateFiles({ root: TEMPLATES_ROOT, stage, name, variant })
      for (const file of files) reached.add(`${file} ${role} ${variant}`)
    }
  }
  for (const { id, templates = [] } of table.rules) {
    for (const place of templates) {
      for (const role of place.roles) {
        for (const variant of variantsOf(place)) {
          const where = `${place.file} ${role} ${variant}`
          assert.ok(reached.has(where), `${id}: ${where}`)
        }
      }
    }
  }
})
void test('every assignment and every choice of its answer has a rule', () => {
  const files = new Set(table.rules.flatMap(({ templates = [] }) =>
    templates.map(({ file }) => file)))
  const wanted = new Set<string>()
  for (const { stage, name, answer } of listAssignments()) {
    assert.ok(files.has(`${stage}/${name}.md`), `${stage}/${name}: no rule`)
    for (const value of choices(answer, name)) wanted.add(`${stage}/${name}:${value}`)
  }
  const named = new Set(table.rules.flatMap(({ actions = [] }) => actions))
  assert.deepEqual([...named].sort(), [...wanted].sort())
})
