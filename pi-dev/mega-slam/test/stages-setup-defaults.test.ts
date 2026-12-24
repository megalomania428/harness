import assert from 'node:assert/strict'
import { test } from 'node:test'
import { defaultModels } from '../src/stages/setup/defaults.ts'
void test('the defaults follow the roles of the skill and variant 04', () => {
  const architect = { id: 'x/y', thinking: 'high' }
  assert.deepEqual(defaultModels('06', architect).architect, [architect])
  assert.equal(defaultModels('06', architect).executor[0].thinking, 'medium')
  assert.equal(defaultModels('04', architect).executor[0].thinking, 'high')
  assert.equal(defaultModels('06', architect).reviewer.length, 4)
  assert.equal(defaultModels('06', architect).expert.length, 4)
})
