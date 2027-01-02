import assert from 'node:assert/strict'
import { test } from 'node:test'
import { checkValue } from '../src/core/schema.ts'
import { modelArgument } from '../src/core/models.ts'
import type { FormContext } from '../src/core/stage.ts'
import type { ModelRole } from '../src/core/state.ts'
import {
  ACTIONS, parseModelList, setupProblems, setupStage
} from '../src/stages/setup/index.ts'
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
const SONNET_55 = 'anthropic/claude-sonnet-5-5'
const SONNET_56 = 'anthropic/claude-sonnet-5-6'
const OPUS_55 = 'anthropic/claude-opus-5-5'
const OPUS_56 = 'anthropic/claude-opus-5-6'
const KNOWN = ['fake/lead', 'fake/worker', SONNET_55, SONNET_56, OPUS_55, OPUS_56]
const TYPED = 'Ввести список строкой'
// Changes the models of a role from the list by the answers to the dialogs that follow
// the choice of the role; gives the new list and the options of these dialogs, none for
// an input.
async function changed (
  role: ModelRole, list: string, answers: Array<string | undefined>, known = KNOWN
): Promise<{ models: string, menus: string[][] }> {
  const config = validSetup()
  config.models[role] = parseModelList(list) ?? []
  const script = [ACTIONS.models, role, ...answers, ACTIONS.confirm]
  const menus: string[][] = []
  const next = async (options: string[]): Promise<string | undefined> => {
    menus.push(options)
    return script.shift()
  }
  const ctx = {
    state: { sessionModel: 'fake/lead:high' },
    catalog: () => fakeCatalog(known),
    ui: {
      hasUI: true,
      ui: {
        select: async (_title: string, options: string[]) => await next(options),
        input: async () => await next([]),
        notify: (text: string) => { throw new Error(text) }
      }
    }
  } as unknown as FormContext
  const value = await setupStage.form?.(ctx, { step: 'confirm', proposal: config },
    'confirm') as { config: typeof config }
  assert.deepEqual(script, [])
  return {
    models: value.config.models[role].map(modelArgument).join(', '),
    menus: menus.slice(2, -1)
  }
}
void test('a Sonnet of the menu takes the place and the level of the one in the list',
  async () => {
    const list = `fake/lead:high, ${SONNET_55}:low, fake/worker:medium`
    const menu = [`${SONNET_55}:low`, `${SONNET_56}:low`, TYPED]
    for (const role of ['scout', 'executor', 'fixer_complex'] as const) {
      assert.deepEqual(await changed(role, list, [`${SONNET_56}:low`]), {
        models: `fake/lead:high, ${SONNET_56}:low, fake/worker:medium`, menus: [menu]
      })
    }
    assert.deepEqual(await changed('scout', list, [undefined]),
      { models: list, menus: [menu] })
  })
void test('the architect is picked at the level of the session', async () => {
  const menu = ['fake/lead:high', `${OPUS_55}:high`, `${OPUS_56}:high`, TYPED]
  assert.deepEqual(await changed('architect', 'fake/worker:low', [`${OPUS_56}:high`]),
    { models: `${OPUS_56}:high`, menus: [menu] })
  assert.deepEqual(await changed('architect', 'fake/worker:low', ['fake/lead:high']),
    { models: 'fake/lead:high', menus: [menu] })
})
void test('a pick leaves the architect one model of two typed ones', async () => {
  const answers = [TYPED, 'fake/worker:low, fake/lead:low', ACTIONS.models, 'architect',
    `${OPUS_56}:high`]
  const { models } = await changed('architect', 'fake/worker:low', answers)
  assert.equal(models, `${OPUS_56}:high`)
})
void test('the menu hides the models Pi cannot run', async () => {
  const known = ['fake/lead', 'fake/worker', SONNET_55, OPUS_55]
  const scout = await changed('scout', `${SONNET_55}:low`, [`${SONNET_55}:low`], known)
  assert.deepEqual(scout.menus, [[`${SONNET_55}:low`, TYPED]])
  const architect = await changed('architect', 'fake/lead:high', [undefined], known)
  assert.deepEqual(architect.menus, [['fake/lead:high', `${OPUS_55}:high`, TYPED]])
})
void test('a role without one Sonnet and the last choice take a typed list', async () => {
  const typed = 'fake/worker:high, fake/lead:low'
  const two = `${SONNET_55}:low, ${SONNET_56}:low`
  for (const list of ['fake/lead:high, fake/worker:low', two]) {
    assert.deepEqual(await changed('reviewer', list, [typed]),
      { models: typed, menus: [[]] })
    assert.deepEqual(await changed('reviewer', list, [undefined]),
      { models: list, menus: [[]] })
  }
  const scout = await changed('scout', `${SONNET_55}:low`, [TYPED, typed])
  assert.equal(scout.models, typed)
  assert.deepEqual(scout.menus.at(-1), [])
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
