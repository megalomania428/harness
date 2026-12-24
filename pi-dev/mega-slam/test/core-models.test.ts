import assert from 'node:assert/strict'
import { test } from 'node:test'
import { modelProblem, parseModelArgument } from '../src/core/models.ts'
import { fakeCatalog } from './run-builder.ts'
void test('a model is usable when Pi knows it with credentials and the level', () => {
  const catalog = fakeCatalog()
  assert.equal(modelProblem(catalog, { id: 'fake/lead', thinking: 'high' }), undefined)
  const problem = (id: string, thinking: string): string =>
    modelProblem(catalog, { id, thinking }) ?? ''
  assert.match(problem('fake/none', 'high'), /unknown/)
  assert.match(problem('nonsense', 'high'), /provider/)
  assert.match(problem('fake/lead', 'turbo'), /turbo/)
  assert.deepEqual(parseModelArgument('a/b/c:max'), { id: 'a/b/c', thinking: 'max' })
  assert.equal(parseModelArgument('a:max'), undefined)
})
