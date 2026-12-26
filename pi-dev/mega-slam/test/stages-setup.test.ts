import assert from 'node:assert/strict'
import { test } from 'node:test'
import { checkValue } from '../src/core/schema.ts'
import { parseModelList, setupProblems } from '../src/stages/setup/index.ts'
import { buildAssignment, listAssignments } from '../src/templates.ts'
import { fakeCatalog, validSetup } from './run-builder.ts'
void test('the checks of the code refuse what the schema lets through', () => {
  const catalog = fakeCatalog()
  assert.deepEqual(setupProblems(catalog, validSetup()), [])
  const bad = validSetup({ variant: '07', repo_syllable: 'Re-po', idle_minutes: 9 })
  bad.models.scout = [{ id: 'fake/worker', thinking: 'ultra' }]
  const lead = { id: 'fake/lead', thinking: 'high' }
  bad.models.reviewer = [lead, lead]
  bad.models.architect = [lead, { id: 'fake/worker', thinking: 'medium' }]
  bad.models.executor = [lead]
  const schema = listAssignments().find((item) => item.name === 'moderator-setup')?.answer
  assert.deepEqual(schema === undefined ? ['no schema'] : checkValue(schema, bad), [])
  const problems = setupProblems(catalog, bad)
  for (const part of ['variant 07', 'repo_syllable', 'idle_minutes', 'thinking ultra',
    'reviewer: a model twice', 'architect: one model', 'executor: fewer than 2']) {
    assert.ok(problems.some((problem) => problem.includes(part)), part)
  }
})
void test('the setup answer carries the worktree syllables', () => {
  const schema = listAssignments().find((item) => item.name === 'moderator-setup')?.answer
  assert.ok(schema !== undefined)
  assert.deepEqual(checkValue(schema, validSetup()), [])
  const rest: Record<string, unknown> = { ...validSetup() }
  Reflect.deleteProperty(rest, 'task_syllable')
  assert.ok(checkValue(schema, rest).some((problem) => problem.includes('task_syllable')))
})
void test('a list of models typed by the human parses or is refused whole', () => {
  assert.deepEqual(parseModelList('a/b:high, c/d/e:low'),
    [{ id: 'a/b', thinking: 'high' }, { id: 'c/d/e', thinking: 'low' }])
  assert.equal(parseModelList('a/b:high, nonsense'), undefined)
  assert.equal(parseModelList(' '), undefined)
})
void test('the moderator assignment builds from the run data', async () => {
  const text = await buildAssignment({
    stage: 'setup',
    name: 'moderator-setup',
    variant: '06',
    data: {
      task_path: '/r/task.md', models: '- a/b: high', variants: '- 06', defaults: '{}'
    }
  })
  assert.ok(text.includes('/r/task.md'))
  assert.ok(text.includes('"repo_syllable"'))
  assert.ok(text.includes('"questions"'))
})
